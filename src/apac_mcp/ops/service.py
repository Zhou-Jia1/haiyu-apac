"""Ops service layer for MCP and skill monitoring."""

from __future__ import annotations

import asyncio
import os
import sys
from datetime import UTC, datetime
from pathlib import Path
from time import perf_counter
from typing import Any

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from apac_mcp.shared.config import Settings
from apac_mcp.shared.openclaw_registry import get_expected_openclaw_skills


ROOT = Path(__file__).resolve().parents[3]
ENV_FILE = ROOT / ".env"
SERVER_MODULES = {
    "market-data-mcp": "apac_mcp.market_data.server",
    "news-filings-mcp": "apac_mcp.news_filings.server",
    "report-mcp": "apac_mcp.report.server",
}
CORE_DATASET_NAMES = {"market_snapshot", "sector_snapshot", "trend_snapshot", "headlines"}


def _preferred_python_executable() -> str:
    candidates = [
        ROOT / ".venv" / "Scripts" / "python.exe",
        ROOT / ".venv" / "bin" / "python",
    ]
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return sys.executable


def _server_params(module_name: str) -> StdioServerParameters:
    env = os.environ.copy()
    python_path = str(ROOT / "src")
    env["PYTHONPATH"] = python_path + os.pathsep + env.get("PYTHONPATH", "")
    return StdioServerParameters(
        command=_preferred_python_executable(),
        args=["-m", module_name],
        env=env,
    )


def _parse_timestamp(value: str | None) -> datetime | None:
    if not value:
        return None
    raw_value = value.strip()
    try:
        normalized = raw_value.replace("Z", "+00:00")
        parsed = datetime.fromisoformat(normalized)
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=UTC)
        return parsed.astimezone(UTC)
    except ValueError:
        pass
    for fmt in ("%Y%m%dT%H%M%S", "%Y%m%dT%H%M", "%Y%m%d"):
        try:
            return datetime.strptime(raw_value, fmt).replace(tzinfo=UTC)
        except ValueError:
            continue
    return None


def _age_seconds(value: str | None) -> int | None:
    parsed = _parse_timestamp(value)
    if not parsed:
        return None
    delta = datetime.now(UTC) - parsed
    return max(0, int(delta.total_seconds()))


def _freshness_status(age_seconds: int | None, *, stale_after: int) -> str:
    if age_seconds is None:
        return "missing"
    if age_seconds <= stale_after:
        return "fresh"
    if age_seconds <= stale_after * 3:
        return "warm"
    return "stale"


class OpsService:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    async def get_system_health(
        self,
        *,
        runtime_state: dict[str, Any] | None = None,
        expected_skills: list[str] | None = None,
    ) -> dict[str, Any]:
        runtime_state = runtime_state or {}
        skill_names = expected_skills or get_expected_openclaw_skills()

        server_results = await asyncio.gather(
            *[
                self._probe_server(name, module_name)
                for name, module_name in SERVER_MODULES.items()
            ]
        )
        servers = {item["name"]: item for item in server_results}
        skills = self._build_skill_health(runtime_state.get("skillRuns"), skill_names)
        data_health = self._build_data_health(runtime_state)
        provider_readiness = self._build_provider_readiness(runtime_state)
        datasets = data_health["datasets"]
        stale_core_dataset = any(
            datasets[name]["status"] == "stale"
            for name in CORE_DATASET_NAMES
            if name in datasets
        )
        stale_non_core_dataset = any(
            item["status"] == "stale"
            for name, item in datasets.items()
            if name not in CORE_DATASET_NAMES
        )

        overall_status = "ok"
        if any(not item["ok"] for item in servers.values()):
            overall_status = "down"
        elif stale_core_dataset or any(
            item["status"] == "error" for item in skills["items"].values()
        ):
            overall_status = "degraded"
        elif any(
            dataset["status"] in {"missing", "warm"}
            for dataset in data_health["datasets"].values()
        ) or stale_non_core_dataset or any(
            item["status"] in {"idle", "stale", "watch"}
            for item in skills["items"].values()
        ):
            overall_status = "watch"

        return {
            "checked_at": datetime.now(UTC).replace(microsecond=0).isoformat(),
            "provider": self.settings.provider,
            "overall_status": overall_status,
            "servers": servers,
            "skills": skills,
            "data_health": data_health,
            "provider_readiness": provider_readiness,
            "summary": {
                "healthy_servers": sum(1 for item in servers.values() if item["ok"]),
                "total_servers": len(servers),
                "fresh_datasets": sum(
                    1
                    for item in data_health["datasets"].values()
                    if item["status"] == "fresh"
                ),
                "total_datasets": len(data_health["datasets"]),
                "failing_skills": sum(
                    1 for item in skills["items"].values() if item["status"] == "error"
                ),
                "active_skills": sum(
                    1 for item in skills["items"].values() if item["status"] != "idle"
                ),
                "total_skills": len(skills["items"]),
            },
        }

    async def _probe_server(self, name: str, module_name: str) -> dict[str, Any]:
        started_at = perf_counter()
        try:
            params = _server_params(module_name)
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools = await session.list_tools()
            latency_ms = round((perf_counter() - started_at) * 1000, 1)
            return {
                "name": name,
                "ok": True,
                "status": "ok" if latency_ms <= 1500 else "slow",
                "latency_ms": latency_ms,
                "tool_count": len(tools.tools),
                "tools": [tool.name for tool in tools.tools],
            }
        except Exception as exc:  # noqa: BLE001
            latency_ms = round((perf_counter() - started_at) * 1000, 1)
            return {
                "name": name,
                "ok": False,
                "status": "down",
                "latency_ms": latency_ms,
                "tool_count": 0,
                "tools": [],
                "error": str(exc),
            }

    def _build_skill_health(
        self,
        raw_skill_runs: dict[str, Any] | list[dict[str, Any]] | None,
        expected_skills: list[str],
    ) -> dict[str, Any]:
        skill_runs = self._normalize_skill_runs(raw_skill_runs)
        ordered_names = list(dict.fromkeys([*expected_skills, *skill_runs.keys()]))
        items: dict[str, Any] = {}

        for name in ordered_names:
            record = skill_runs.get(name, {})
            age_seconds = _age_seconds(record.get("lastRunAt"))
            status = record.get("status") or "idle"
            if status == "ok" and age_seconds is not None and age_seconds > 24 * 3600:
                status = "stale"
            items[name] = {
                "name": name,
                "status": status,
                "age_seconds": age_seconds,
                "last_run_at": record.get("lastRunAt"),
                "last_success_at": record.get("lastSuccessAt"),
                "duration_ms": record.get("durationMs"),
                "run_count": int(record.get("runCount") or 0),
                "fail_count": int(record.get("failCount") or 0),
                "error": record.get("error"),
                "meta": record.get("meta") or {},
            }

        return {"items": items}

    def _build_data_health(self, runtime_state: dict[str, Any]) -> dict[str, Any]:
        snapshot = runtime_state.get("lastMarketSnapshot") or {}
        sectors = runtime_state.get("lastSectorSnapshot") or {}
        trends = runtime_state.get("lastTrendSnapshot") or {}
        headlines = runtime_state.get("lastHeadlines") or {}
        close_package = runtime_state.get("lastClosePackage") or {}

        market_timestamp = snapshot.get("as_of") or runtime_state.get("lastSyncAt")
        sector_timestamp = sectors.get("as_of") or runtime_state.get("lastSyncAt")
        trend_timestamp = trends.get("as_of") or runtime_state.get("lastSyncAt")
        news_timestamp = (
            headlines.get("fetched_at")
            or headlines.get("collected_at")
            or runtime_state.get("lastNewsAt")
        )
        news_items = headlines.get("headlines") or []
        if not news_timestamp and news_items:
            news_timestamp = news_items[0].get("published_at")
        news_timestamp = news_timestamp or runtime_state.get("lastSyncAt")
        close_timestamp = (
            runtime_state.get("closeAutomation", {}).get("lastAt")
            or runtime_state.get("lastSyncAt")
        )

        datasets = {
            "market_snapshot": self._dataset_health(
                name="market_snapshot",
                timestamp=market_timestamp,
                stale_after=15 * 60,
                detail=f"quotes={len(snapshot.get('quotes') or [])}",
            ),
            "sector_snapshot": self._dataset_health(
                name="sector_snapshot",
                timestamp=sector_timestamp,
                stale_after=15 * 60,
                detail=f"boards={len(sectors.get('boards') or [])}",
            ),
            "trend_snapshot": self._dataset_health(
                name="trend_snapshot",
                timestamp=trend_timestamp,
                stale_after=15 * 60,
                detail=f"signals={len(trends.get('signals') or [])}",
            ),
            "headlines": self._dataset_health(
                name="headlines",
                timestamp=news_timestamp,
                stale_after=30 * 60,
                detail=f"count={len(news_items)}",
            ),
            "close_package": self._dataset_health(
                name="close_package",
                timestamp=close_timestamp,
                stale_after=24 * 3600,
                detail=close_package.get("report", {}).get("title") or "no_report",
            ),
        }
        return {"datasets": datasets}

    def _build_provider_readiness(self, runtime_state: dict[str, Any]) -> dict[str, Any]:
        overview = runtime_state.get("lastMarketOverview") or {}
        runtime_support = overview.get("support") or {}
        support = self._merge_support_with_fallback(runtime_support)
        news_source_mode = str(runtime_state.get("newsSourceMode") or "hybrid").lower()
        if news_source_mode not in {"hybrid", "api", "browser"}:
            news_source_mode = "hybrid"
        env_file_exists = ENV_FILE.exists()

        quote_key_ready = any(
            [
                bool(self.settings.tushare_token),
                bool(self.settings.finnhub_api_key),
                bool(self.settings.alpha_vantage_api_key),
            ]
        )
        live_mode = self.settings.provider == "live"

        credentials = {
            "env_file": {
                "configured": env_file_exists,
                "status": "configured" if env_file_exists else "missing",
                "detail": str(ENV_FILE),
            },
            "tushare": {
                "configured": bool(self.settings.tushare_token),
                "status": "configured" if self.settings.tushare_token else "missing",
                "detail": "CN quotes, sectors, trends",
            },
            "finnhub": {
                "configured": bool(self.settings.finnhub_api_key),
                "status": "configured" if self.settings.finnhub_api_key else "missing",
                "detail": "APAC/global quotes and news",
            },
            "alpha_vantage": {
                "configured": bool(self.settings.alpha_vantage_api_key),
                "status": (
                    "configured" if self.settings.alpha_vantage_api_key else "missing"
                ),
                "detail": "FX and quote fallback",
            },
            "news_feeds": {
                "configured": bool(self.settings.news_feeds),
                "status": "configured" if self.settings.news_feeds else "missing",
                "count": len(self.settings.news_feeds),
                "detail": "Custom RSS/Atom news feeds",
            },
            "browser_news": {
                "configured": bool(self.settings.browser_news_enabled),
                "status": (
                    "configured" if self.settings.browser_news_enabled else "disabled"
                ),
                "count": len(self.settings.browser_news_queries),
                "detail": "OpenClaw built-in browser news search",
            },
            "filings_feeds": {
                "configured": bool(self.settings.filings_feeds),
                "status": "configured" if self.settings.filings_feeds else "missing",
                "count": len(self.settings.filings_feeds),
                "detail": "Exchange/company filings feeds",
            },
            "symbol_map": {
                "configured": bool(self.settings.live_symbol_map),
                "status": "configured" if self.settings.live_symbol_map else "missing",
                "count": len(self.settings.live_symbol_map),
                "detail": "Provider symbol overrides",
            },
        }

        capabilities = {
            "quotes_live": {
                "status": (
                    "ready"
                    if live_mode
                    and (
                        quote_key_ready
                        or ((support.get("quotes") or {}).get("coverage") in {"full", "partial"})
                    )
                    else "missing" if live_mode else "mock"
                ),
                "detail": "实时指数/行情快照（含 Yahoo fallback）",
            },
            "cn_sectors_live": {
                "status": (
                    "ready"
                    if live_mode and self.settings.tushare_token
                    else "missing" if live_mode else "mock"
                ),
                "detail": "中国市场板块热区",
            },
            "cn_trends_live": {
                "status": (
                    "ready"
                    if live_mode and self.settings.tushare_token
                    else "missing" if live_mode else "mock"
                ),
                "detail": "中国市场趋势信号",
            },
            "apac_sectors_full": {
                "status": self._full_apac_status(
                    mode=self.settings.provider,
                    coverage=((support.get("sectors") or {}).get("coverage")),
                ),
                "detail": "日/港/新/澳完整板块矩阵",
            },
            "apac_trends_full": {
                "status": self._full_apac_status(
                    mode=self.settings.provider,
                    coverage=((support.get("trends") or {}).get("coverage")),
                ),
                "detail": "日/港/新/澳完整趋势引擎",
            },
            "news_pipeline_live": {
                "status": (
                    "ready"
                    if live_mode
                    and (
                        self.settings.finnhub_api_key
                        or self.settings.alpha_vantage_api_key
                        or self.settings.news_feeds
                        or self.settings.browser_news_enabled
                    )
                    else "missing" if live_mode else "mock"
                ),
                "detail": "新闻聚合与摘要",
            },
            "news_browser_search": {
                "status": (
                    "ready"
                    if live_mode and self.settings.browser_news_enabled
                    else "disabled" if live_mode else "mock"
                ),
                "detail": f"OpenClaw 浏览器检索新闻通道（mode={news_source_mode}）",
            },
            "filings_pipeline_live": {
                "status": (
                    "ready"
                    if live_mode and bool(self.settings.filings_feeds)
                    else "missing" if live_mode else "mock"
                ),
                "detail": "公告/披露抓取",
            },
        }

        next_actions = self._build_next_actions(
            live_mode=live_mode,
            env_file_exists=env_file_exists,
            quote_key_ready=quote_key_ready,
            support=support,
        )

        return {
            "mode": self.settings.provider,
            "mode_status": "live" if live_mode else "mock",
            "env_file_exists": env_file_exists,
            "credentials": credentials,
            "capabilities": capabilities,
            "runtime_support": support,
            "news_source_mode": news_source_mode,
            "next_actions": next_actions,
        }

    def _dataset_health(
        self,
        *,
        name: str,
        timestamp: str | None,
        stale_after: int,
        detail: str,
    ) -> dict[str, Any]:
        age_seconds = _age_seconds(timestamp)
        return {
            "name": name,
            "status": _freshness_status(age_seconds, stale_after=stale_after),
            "last_at": timestamp,
            "age_seconds": age_seconds,
            "detail": detail,
        }

    def _normalize_skill_runs(
        self, raw_skill_runs: dict[str, Any] | list[dict[str, Any]] | None
    ) -> dict[str, dict[str, Any]]:
        if isinstance(raw_skill_runs, dict):
            return {
                str(name): value
                for name, value in raw_skill_runs.items()
                if isinstance(value, dict)
            }
        if isinstance(raw_skill_runs, list):
            normalized: dict[str, dict[str, Any]] = {}
            for item in raw_skill_runs:
                if not isinstance(item, dict) or not item.get("name"):
                    continue
                normalized[str(item["name"])] = item
            return normalized
        return {}

    def _full_apac_status(self, *, mode: str, coverage: str | None) -> str:
        normalized = (coverage or "").lower()
        if mode != "live":
            return "mock"
        if normalized == "full":
            return "ready"
        if normalized == "partial":
            return "partial"
        return "missing"

    def _merge_support_with_fallback(self, support: dict[str, Any] | Any) -> dict[str, Any]:
        fallback = self._support_from_settings()
        if not isinstance(support, dict):
            return fallback
        merged = dict(fallback)
        for key in ("quotes", "sectors", "trends"):
            value = support.get(key)
            if isinstance(value, dict) and value:
                merged[key] = value
        return merged

    def _support_from_settings(self) -> dict[str, Any]:
        quote_markets = {
            str(item.get("market") or "").upper()
            for item in (self.settings.default_market_snapshot or [])
            if isinstance(item, dict) and item.get("market")
        }
        quote_coverage = "full" if quote_markets else "none"

        proxy_markets = {
            str(market or "").upper()
            for market in self.settings.proxy_sector_boards.keys()
            if market
        }
        expected_apac_markets = {"HK", "JP", "SG", "AU"}
        if self.settings.tushare_token:
            expected_apac_markets.add("CN")
        present_markets = set(proxy_markets)
        if self.settings.tushare_token:
            present_markets.add("CN")
        if expected_apac_markets and expected_apac_markets.issubset(present_markets):
            apac_coverage = "full"
        elif present_markets:
            apac_coverage = "partial"
        else:
            apac_coverage = "none"
        unsupported_markets = sorted(expected_apac_markets - present_markets)

        return {
            "quotes": {
                "coverage": quote_coverage,
                "supported_quotes": len(quote_markets),
                "failed_quotes": 0,
            },
            "sectors": {
                "coverage": apac_coverage,
                "boards": len(present_markets),
                "unsupported_markets": unsupported_markets,
            },
            "trends": {
                "coverage": apac_coverage,
                "signals": len(present_markets),
                "unsupported_markets": unsupported_markets,
            },
        }

    def _build_next_actions(
        self,
        *,
        live_mode: bool,
        env_file_exists: bool,
        quote_key_ready: bool,
        support: dict[str, Any],
    ) -> list[str]:
        actions: list[str] = []
        if not env_file_exists:
            actions.append("创建 .env，并写入 APAC_MCP_PROVIDER=live")
        if not live_mode:
            actions.append("将 provider 从 mock 切到 live，才能启用真实行情链路")
        if live_mode and not quote_key_ready:
            actions.append("如需增强行情稳定性，建议配置至少一个行情 key：TUSHARE_TOKEN、FINNHUB_API_KEY、ALPHA_VANTAGE_API_KEY")
        if live_mode and not self.settings.tushare_token:
            actions.append("补 TUSHARE_TOKEN，当前中国板块热区和趋势信号无法 live 输出")
        if (
            live_mode
            and not self.settings.news_feeds
            and not self.settings.browser_news_enabled
        ):
            actions.append("补 APAC_NEWS_FEEDS_JSON，用于交易所/公司新闻源聚合")
        if live_mode and not self.settings.filings_feeds:
            actions.append("补 APAC_FILINGS_FEEDS_JSON，用于公告/披露流")
        if live_mode and not self.settings.live_symbol_map:
            actions.append("如需修正 JP/HK/SG/AU 指数映射，补 APAC_LIVE_SYMBOL_MAP_JSON")

        sectors = support.get("sectors") or {}
        trends = support.get("trends") or {}
        if live_mode and sectors.get("coverage") != "full":
            actions.append("接入 HK/JP/SG/AU 的 sector-capable provider，补齐 APAC 板块热区")
        if live_mode and trends.get("coverage") != "full":
            actions.append("接入 HK/JP/SG/AU 的 breadth/trend 数据源，补齐 APAC 趋势引擎")

        return list(dict.fromkeys(actions))
