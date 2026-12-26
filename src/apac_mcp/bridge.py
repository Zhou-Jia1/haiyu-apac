"""Bridge CLI that calls local MCP servers over stdio for dashboard integration."""

from __future__ import annotations

import asyncio
from datetime import date
import json
import os
import sys
import traceback
from pathlib import Path
from typing import Any

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from apac_mcp.shared.config import get_settings


ROOT = Path(__file__).resolve().parents[2]


def _preferred_python_executable() -> str:
    candidates = [
        ROOT / ".venv" / "Scripts" / "python.exe",
        ROOT / ".venv" / "bin" / "python",
    ]
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return sys.executable


def _configure_stdio_utf8() -> None:
    for stream_name in ("stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:  # noqa: BLE001
                continue


def _sanitize(value: Any) -> Any:
    if isinstance(value, str):
        return value.encode("utf-8", "replace").decode("utf-8")
    if isinstance(value, list):
        return [_sanitize(item) for item in value]
    if isinstance(value, dict):
        return {key: _sanitize(item) for key, item in value.items()}
    return value


def _server_params(module_name: str) -> StdioServerParameters:
    env = os.environ.copy()
    python_path = str(ROOT / "src")
    env["PYTHONPATH"] = python_path + os.pathsep + env.get("PYTHONPATH", "")
    return StdioServerParameters(
        command=_preferred_python_executable(),
        args=["-m", module_name],
        env=env,
    )


def _extract_text_content(result: Any) -> str:
    chunks: list[str] = []
    for item in getattr(result, "content", []) or []:
        text = getattr(item, "text", None)
        if text:
            chunks.append(str(text))
    return "\n".join(chunks).strip()


async def _call_tool(module_name: str, tool_name: str, arguments: dict[str, Any]) -> Any:
    params = _server_params(module_name)
    payload: Any = {}
    deferred_error: str | None = None
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            result = await session.call_tool(tool_name, _sanitize(arguments))
            structured = getattr(result, "structuredContent", None)
            text = _extract_text_content(result)
            if getattr(result, "isError", False):
                deferred_error = text or f"{tool_name} returned an unknown MCP error."
            elif structured is not None:
                payload = structured
            elif not text:
                payload = {}
            else:
                try:
                    payload = json.loads(text)
                except json.JSONDecodeError:
                    payload = {"ok": True, "message": text}
    if deferred_error:
        raise RuntimeError(deferred_error)
    return payload


async def _list_tools(module_name: str) -> list[str]:
    params = _server_params(module_name)
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            return [tool.name for tool in tools.tools]


async def _status() -> dict[str, Any]:
    market_tools = await _list_tools("apac_mcp.market_data.server")
    news_tools = await _list_tools("apac_mcp.news_filings.server")
    report_tools = await _list_tools("apac_mcp.report.server")
    ops_tools = await _list_tools("apac_mcp.ops.server")
    provider = get_settings().provider
    return {
        "ok": True,
        "cwd": str(ROOT),
        "provider": provider,
        "servers": {
            "market-data-mcp": {"ok": True, "tools": market_tools},
            "news-filings-mcp": {"ok": True, "tools": news_tools},
            "report-mcp": {"ok": True, "tools": report_tools},
            "ops-mcp": {"ok": True, "tools": ops_tools},
        },
    }


async def _market_snapshot(payload: dict[str, Any]) -> dict[str, Any]:
    return await _call_tool(
        "apac_mcp.market_data.server",
        "get_market_snapshot",
        {
            "region": payload.get("region", "apac"),
            "instruments": payload.get("instruments"),
        },
    )


async def _market_overview(payload: dict[str, Any]) -> dict[str, Any]:
    return await _call_tool(
        "apac_mcp.market_data.server",
        "get_market_overview",
        {
            "region": payload.get("region", "apac"),
            "instruments": payload.get("instruments"),
        },
    )


async def _quote(payload: dict[str, Any]) -> dict[str, Any]:
    return await _call_tool(
        "apac_mcp.market_data.server",
        "get_quote",
        {
            "symbol": payload["symbol"],
            "market": payload.get("market"),
            "display_name": payload.get("display_name"),
            "currency": payload.get("currency"),
        },
    )


async def _headlines(payload: dict[str, Any]) -> dict[str, Any]:
    return await _call_tool(
        "apac_mcp.news_filings.server",
        "get_headlines",
        {
            "region": payload.get("region", "apac"),
            "limit": int(payload.get("limit", 8)),
            "query": payload.get("query"),
            "source_mode": payload.get("source_mode", "hybrid"),
        },
    )


async def _company_news(payload: dict[str, Any]) -> dict[str, Any]:
    return await _call_tool(
        "apac_mcp.news_filings.server",
        "get_company_news",
        {
            "symbol": payload["symbol"],
            "limit": int(payload.get("limit", 6)),
            "source_mode": payload.get("source_mode", "hybrid"),
        },
    )


async def _filings(payload: dict[str, Any]) -> dict[str, Any]:
    return await _call_tool(
        "apac_mcp.news_filings.server",
        "get_filings",
        {
            "exchange": payload["exchange"],
            "limit": int(payload.get("limit", 8)),
        },
    )


async def _compose_close_package(payload: dict[str, Any]) -> dict[str, Any]:
    report_date = str(payload.get("report_date") or "").strip() or date.today().isoformat()
    market_overview = await _market_overview(payload)
    market_snapshot = market_overview.get("snapshot", {})
    headlines = await _headlines(
        {
            "region": payload.get("region", "apac"),
            "limit": payload.get("headline_limit", 6),
            "query": payload.get("query"),
            "source_mode": payload.get("source_mode", "hybrid"),
        }
    )
    filings_payload = None
    if payload.get("exchange"):
        try:
            filings_payload = await _filings(
                {"exchange": payload["exchange"], "limit": payload.get("filing_limit", 6)}
            )
        except Exception as exc:  # noqa: BLE001
            filings_payload = {"ok": False, "error": str(exc), "filings": []}

    report = await _call_tool(
        "apac_mcp.report.server",
        "compose_apac_close_report",
        {
            "report_date": report_date,
            "market_snapshot": market_snapshot,
            "headlines": headlines.get("headlines", []),
            "house_view": payload.get("house_view"),
            "watchlist": payload.get("watchlist", []),
        },
    )
    email = await _call_tool(
        "apac_mcp.report.server",
        "render_email_package",
        {"title": report["title"], "markdown": report["markdown"]},
    )
    quality = await _call_tool(
        "apac_mcp.report.server",
        "score_report_quality",
        {"markdown": report["markdown"]},
    )
    return {
        "ok": True,
        "market_overview": market_overview,
        "market_snapshot": market_snapshot,
        "headlines": headlines,
        "filings": filings_payload,
        "report": report,
        "email": email,
        "quality": quality,
    }


async def _ops_health(payload: dict[str, Any]) -> dict[str, Any]:
    return await _call_tool(
        "apac_mcp.ops.server",
        "get_system_health",
        {
            "runtime_state": payload.get("runtime_state") or {},
            "expected_skills": payload.get("expected_skills"),
        },
    )


async def _dispatch(action: str, payload: dict[str, Any]) -> dict[str, Any]:
    if action == "status":
        return await _status()
    if action == "market_snapshot":
        return await _market_snapshot(payload)
    if action == "market_overview":
        return await _market_overview(payload)
    if action == "quote":
        return await _quote(payload)
    if action == "headlines":
        return await _headlines(payload)
    if action == "company_news":
        return await _company_news(payload)
    if action == "filings":
        return await _filings(payload)
    if action == "close_package":
        return await _compose_close_package(payload)
    if action == "ops_health":
        return await _ops_health(payload)
    if action == "system_health":
        return await _ops_health(payload)
    raise ValueError(f"Unsupported action: {action}")


def _payload_from_argv(action: str, argv: list[str]) -> dict[str, Any]:
    if len(argv) <= 2:
        return {}

    raw_arg = argv[2].strip()
    if not raw_arg:
        return {}

    if raw_arg.startswith("{"):
        return _sanitize(json.loads(raw_arg))

    if action == "quote":
        return {"symbol": raw_arg}
    if action == "fx":
        pair = [item.strip().upper() for item in raw_arg.split("/")]
        return {
            "from_currency": pair[0] if pair else "",
            "to_currency": pair[1] if len(pair) > 1 else "",
        }
    if action == "company_news":
        return {"symbol": raw_arg}
    if action == "filings":
        return {"exchange": raw_arg}
    if action in {"market_snapshot", "market_overview", "headlines", "close_package", "ops_health", "system_health"}:
        return {"region": raw_arg}
    return {}


def main() -> None:
    _configure_stdio_utf8()
    action = sys.argv[1] if len(sys.argv) > 1 else "status"
    raw = sys.stdin.read().strip()
    payload = _sanitize(json.loads(raw)) if raw else _payload_from_argv(action, sys.argv)
    try:
        result = asyncio.run(_dispatch(action, payload))
        print(json.dumps(result, ensure_ascii=False))
    except Exception as exc:  # noqa: BLE001
        if os.environ.get("APAC_MCP_BRIDGE_DEBUG"):
            traceback.print_exc()
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        raise SystemExit(1) from exc


if __name__ == "__main__":
    main()
