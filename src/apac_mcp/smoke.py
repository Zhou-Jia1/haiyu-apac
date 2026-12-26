"""Local smoke tests for the three MCP servers."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from apac_mcp.shared.openclaw_registry import get_openclaw_task_registry


ROOT = Path(__file__).resolve().parents[2]
TASK_REGISTRY = get_openclaw_task_registry()
MARKET_MONITOR_SKILL = (TASK_REGISTRY.get("market-monitor") or {}).get("skill")
CLOSE_REPORT_SKILL = (TASK_REGISTRY.get("close-report") or {}).get("skill")
if not MARKET_MONITOR_SKILL or not CLOSE_REPORT_SKILL:
    raise RuntimeError("OpenClaw task registry is missing required smoke-test tasks.")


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
    env.setdefault("APAC_MCP_PROVIDER", "mock")
    python_path = str(ROOT / "src")
    env["PYTHONPATH"] = python_path + os.pathsep + env.get("PYTHONPATH", "")
    return StdioServerParameters(
        command=_preferred_python_executable(),
        args=["-m", module_name],
        env=env,
    )


async def _smoke_market_data() -> dict:
    params = _server_params("apac_mcp.market_data.server")
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            quote = await session.call_tool("get_quote", {"symbol": "N225"})
            snapshot = await session.call_tool("get_market_snapshot", {})
            sectors = await session.call_tool("get_sector_snapshot", {})
            trends = await session.call_tool("get_trend_snapshot", {})
            overview = await session.call_tool("get_market_overview", {})
            fx = await session.call_tool(
                "get_fx", {"from_currency": "USD", "to_currency": "JPY"}
            )
            return {
                "tool_count": len(tools.tools),
                "quote": quote.content[0].text,
                "snapshot": snapshot.content[0].text,
                "sectors": sectors.content[0].text,
                "trends": trends.content[0].text,
                "overview": overview.content[0].text,
                "fx": fx.content[0].text,
            }


async def _smoke_news_filings() -> dict:
    params = _server_params("apac_mcp.news_filings.server")
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            headlines = await session.call_tool("get_headlines", {"limit": 2})
            company = await session.call_tool("get_company_news", {"symbol": "HSI"})
            filings = await session.call_tool("get_filings", {"exchange": "ASX"})
            return {
                "tool_count": len(tools.tools),
                "headlines": headlines.content[0].text,
                "company": company.content[0].text,
                "filings": filings.content[0].text,
            }


async def _smoke_report() -> dict:
    market_payload = json.loads((await _smoke_market_data())["snapshot"])
    news_payload = json.loads((await _smoke_news_filings())["headlines"])

    params = _server_params("apac_mcp.report.server")
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            report = await session.call_tool(
                "compose_apac_close_report",
                {
                    "report_date": "2026-03-11",
                    "market_snapshot": market_payload,
                    "headlines": news_payload["headlines"],
                    "watchlist": ["7203.T", "0005.HK", "BHP.AX"],
                },
            )
            report_payload = json.loads(report.content[0].text)
            email = await session.call_tool(
                "render_email_package",
                {
                    "title": report_payload["title"],
                    "markdown": report_payload["markdown"],
                },
            )
            quality = await session.call_tool(
                "score_report_quality",
                {"markdown": report_payload["markdown"]},
            )
            return {
                "tool_count": len(tools.tools),
                "report": report.content[0].text,
                "email": email.content[0].text,
                "quality": quality.content[0].text,
            }


async def _smoke_ops() -> dict:
    params = _server_params("apac_mcp.ops.server")
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            health = await session.call_tool(
                "get_system_health",
                {
                    "runtime_state": {
                        "lastSyncAt": "2026-03-11T10:30:00+00:00",
                        "lastMarketOverview": {
                            "support": {
                                "quotes": {
                                    "coverage": "partial",
                                    "supported_quotes": 4,
                                    "failed_quotes": 1,
                                },
                                "sectors": {
                                    "coverage": "partial",
                                    "boards": 1,
                                    "unsupported_markets": ["JP", "HK", "SG", "AU"],
                                },
                                "trends": {
                                    "coverage": "partial",
                                    "signals": 1,
                                    "unsupported_markets": ["JP", "HK", "SG", "AU"],
                                },
                            }
                        },
                        "lastMarketSnapshot": {
                            "as_of": "2026-03-11T10:29:30+00:00",
                            "quotes": [{"symbol": "N225"}],
                        },
                        "lastSectorSnapshot": {
                            "as_of": "2026-03-11T10:29:30+00:00",
                            "boards": [{"market": "JP"}],
                        },
                        "lastTrendSnapshot": {
                            "as_of": "2026-03-11T10:29:30+00:00",
                            "signals": [{"market": "JP"}],
                        },
                        "lastHeadlines": {
                            "headlines": [
                                {"headline": "APAC close mixed", "published_at": "2026-03-11T09:55:00+00:00"}
                            ]
                        },
                        "lastClosePackage": {
                            "report": {"title": "亚太市场收评 | 2026-03-11"}
                        },
                        "closeAutomation": {"lastAt": "2026-03-11T10:31:00+00:00"},
                        "skillRuns": {
                            MARKET_MONITOR_SKILL: {
                                "status": "ok",
                                "lastRunAt": "2026-03-11T10:29:30+00:00",
                                "lastSuccessAt": "2026-03-11T10:29:30+00:00",
                                "runCount": 3,
                            },
                            CLOSE_REPORT_SKILL: {
                                "status": "ok",
                                "lastRunAt": "2026-03-11T10:31:00+00:00",
                                "lastSuccessAt": "2026-03-11T10:31:00+00:00",
                                "runCount": 1,
                            },
                        },
                    }
                },
            )
            health_payload = json.loads(health.content[0].text)
            return {
                "tool_count": len(tools.tools),
                "health": health.content[0].text,
                "provider_mode": health_payload.get("provider_readiness", {}).get("mode"),
                "provider_actions": health_payload.get("provider_readiness", {}).get(
                    "next_actions", []
                ),
            }


async def _run(target: str) -> dict:
    if target == "market-data":
        return await _smoke_market_data()
    if target == "news-filings":
        return await _smoke_news_filings()
    if target == "report":
        return await _smoke_report()
    if target == "ops":
        return await _smoke_ops()
    if target == "all":
        return {
            "market-data": await _smoke_market_data(),
            "news-filings": await _smoke_news_filings(),
            "report": await _smoke_report(),
            "ops": await _smoke_ops(),
        }
    raise ValueError(f"Unknown target '{target}'.")


def main() -> None:
    parser = argparse.ArgumentParser(description="Smoke test APAC MCP servers.")
    parser.add_argument(
        "target",
        nargs="?",
        choices=["all", "market-data", "news-filings", "report", "ops"],
        default="all",
    )
    args = parser.parse_args()
    result = asyncio.run(_run(args.target))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
