"""Long-lived NDJSON worker for the desktop BridgeRuntime.

The worker keeps MCP stdio sessions open for its whole lifetime.  It is an
internal desktop Adapter; external MCP entry points remain unchanged.
"""

from __future__ import annotations

import asyncio
from datetime import date
import inspect
import json
import sys
import time
from typing import Any

from apac_mcp import bridge
from apac_mcp.market_data import server as market_server
from apac_mcp.news_filings import server as news_server
from apac_mcp.ops import server as ops_server
from apac_mcp.report import server as report_server
from apac_mcp.shared.config import get_settings


MAX_REQUEST_BYTES = 1024 * 1024
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
MAX_CONCURRENCY = 4
ALLOWED_ACTIONS = {
    "status",
    "market_snapshot",
    "market_overview",
    "quote",
    "fx",
    "headlines",
    "company_news",
    "filings",
    "close_package",
    "ops_health",
    "system_health",
}


class DirectDomainAdapter:
    """Direct Adapter over the same domain functions used by external MCP."""

    TOOLS = {
        "apac_mcp.market_data.server": {
            "get_quote": market_server.get_quote,
            "get_market_snapshot": market_server.get_market_snapshot,
            "get_market_overview": market_server.get_market_overview,
            "get_sector_snapshot": market_server.get_sector_snapshot,
            "get_trend_snapshot": market_server.get_trend_snapshot,
            "get_fx": market_server.get_fx,
        },
        "apac_mcp.news_filings.server": {
            "get_headlines": news_server.get_headlines,
            "get_company_news": news_server.get_company_news,
            "get_filings": news_server.get_filings,
        },
        "apac_mcp.report.server": {
            "compose_apac_close_report": report_server.compose_apac_close_report,
            "render_email_package": report_server.render_email_package,
            "score_report_quality": report_server.score_report_quality,
        },
        "apac_mcp.ops.server": {
            "get_system_health": ops_server.get_system_health,
        },
    }

    async def call_tool(
        self,
        module_name: str,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> Any:
        try:
            function = self.TOOLS[module_name][tool_name]
        except KeyError as exc:
            raise ValueError(f"unsupported domain tool: {module_name}:{tool_name}") from exc
        result = function(**bridge._sanitize(arguments))
        if inspect.isawaitable(result):
            result = await result
        return result

    async def list_tools(self, module_name: str) -> list[str]:
        return sorted(self.TOOLS.get(module_name, {}))


async def _parallel_status(adapter: DirectDomainAdapter) -> dict[str, Any]:
    modules = [
        ("market-data-mcp", "apac_mcp.market_data.server"),
        ("news-filings-mcp", "apac_mcp.news_filings.server"),
        ("report-mcp", "apac_mcp.report.server"),
        ("ops-mcp", "apac_mcp.ops.server"),
    ]
    results = await asyncio.gather(
        *(adapter.list_tools(module) for _, module in modules)
    )
    return {
        "ok": True,
        "cwd": str(bridge.ROOT),
        "provider": get_settings().provider,
        "servers": {
            name: {"ok": True, "tools": tools}
            for (name, _), tools in zip(modules, results, strict=True)
        },
    }


async def _parallel_close_package(payload: dict[str, Any]) -> dict[str, Any]:
    report_date = str(payload.get("report_date") or "").strip() or date.today().isoformat()
    market_task = asyncio.create_task(bridge._market_overview(payload))
    headlines_task = asyncio.create_task(
        bridge._headlines(
            {
                "region": payload.get("region", "apac"),
                "limit": payload.get("headline_limit", 6),
                "query": payload.get("query"),
                "source_mode": payload.get("source_mode", "hybrid"),
            }
        )
    )

    async def load_filings() -> dict[str, Any] | None:
        if not payload.get("exchange"):
            return None
        try:
            return await bridge._filings(
                {"exchange": payload["exchange"], "limit": payload.get("filing_limit", 6)}
            )
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": str(exc), "filings": []}

    filings_task = asyncio.create_task(load_filings())
    market_overview, headlines, filings = await asyncio.gather(
        market_task, headlines_task, filings_task
    )
    market_snapshot = market_overview.get("snapshot", {})
    report = await bridge._call_tool(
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
    email, quality = await asyncio.gather(
        bridge._call_tool(
            "apac_mcp.report.server",
            "render_email_package",
            {"title": report["title"], "markdown": report["markdown"]},
        ),
        bridge._call_tool(
            "apac_mcp.report.server",
            "score_report_quality",
            {"markdown": report["markdown"]},
        ),
    )
    return {
        "ok": True,
        "market_overview": market_overview,
        "market_snapshot": market_snapshot,
        "headlines": headlines,
        "filings": filings,
        "report": report,
        "email": email,
        "quality": quality,
    }


class Worker:
    def __init__(self, adapter: DirectDomainAdapter) -> None:
        self.adapter = adapter
        self.semaphore = asyncio.Semaphore(MAX_CONCURRENCY)
        self.write_lock = asyncio.Lock()

    async def write(self, payload: dict[str, Any]) -> None:
        raw = json.dumps(bridge._sanitize(payload), ensure_ascii=False, separators=(",", ":"))
        encoded = raw.encode("utf-8")
        if len(encoded) > MAX_RESPONSE_BYTES:
            raw = json.dumps(
                {
                    "requestId": payload.get("requestId"),
                    "ok": False,
                    "error": {
                        "code": "RESPONSE_TOO_LARGE",
                        "message": "bridge response exceeds 8 MiB",
                        "retryable": False,
                    },
                },
                ensure_ascii=False,
            )
        async with self.write_lock:
            sys.stdout.write(raw + "\n")
            sys.stdout.flush()

    async def handle(self, request: dict[str, Any]) -> None:
        request_id = str(request.get("requestId") or "").strip()
        action = str(request.get("action") or "").strip()
        payload = request.get("payload") or {}
        deadline_ms = max(1, min(int(request.get("deadlineMs") or 22000), 180000))
        if not request_id or action not in ALLOWED_ACTIONS or not isinstance(payload, dict):
            await self.write(
                {
                    "requestId": request_id or None,
                    "ok": False,
                    "error": {
                        "code": "INVALID_ACTION" if action not in ALLOWED_ACTIONS else "INVALID_ARGUMENT",
                        "message": "invalid bridge request",
                        "retryable": False,
                    },
                }
            )
            return

        queued_at = time.perf_counter()
        try:
            # Both processes are local. Include time spent in the pipe and waiting for a slot.
            budget_ms = deadline_ms
            if request.get("deadlineAt") is not None:
                budget_ms = min(budget_ms, int(request["deadlineAt"]) - time.time_ns() // 1_000_000)
            if budget_ms <= 0:
                raise TimeoutError
            async with asyncio.timeout(budget_ms / 1000):
                async with self.semaphore:
                    started_at = time.perf_counter()
                    if (started_at - queued_at) * 1000 >= budget_ms:
                        raise TimeoutError
                    if action == "status":
                        data = await _parallel_status(self.adapter)
                    elif action == "close_package":
                        data = await _parallel_close_package(payload)
                    elif action == "fx":
                        data = await self.adapter.call_tool(
                            "apac_mcp.market_data.server",
                            "get_fx",
                            {
                                "from_currency": payload.get("from_currency"),
                                "to_currency": payload.get("to_currency"),
                            },
                        )
                    else:
                        data = await bridge._dispatch(action, payload)
                    finished_at = time.perf_counter()
            await self.write(
                {
                    "requestId": request_id,
                    "ok": True,
                    "data": data,
                    "metrics": {
                        "queueMs": round((started_at - queued_at) * 1000, 3),
                        "runMs": round((finished_at - started_at) * 1000, 3),
                    },
                }
            )
        except TimeoutError:
            await self.write(
                {
                    "requestId": request_id,
                    "ok": False,
                    "error": {
                        "code": "DEADLINE_EXCEEDED",
                        "message": f"{action} exceeded {deadline_ms}ms",
                        "retryable": True,
                    },
                }
            )
        except asyncio.CancelledError:
            await self.write(
                {
                    "requestId": request_id,
                    "ok": False,
                    "error": {
                        "code": "JOB_CANCELLED",
                        "message": f"{action} was cancelled",
                        "retryable": False,
                    },
                }
            )
        except Exception as exc:  # noqa: BLE001
            await self.write(
                {
                    "requestId": request_id,
                    "ok": False,
                    "error": {
                        "code": "PROVIDER_UNAVAILABLE",
                        "message": str(exc)[:500],
                        "retryable": True,
                    },
                }
            )


async def _main() -> None:
    bridge._configure_stdio_utf8()
    adapter = DirectDomainAdapter()
    bridge._call_tool = adapter.call_tool
    bridge._list_tools = adapter.list_tools
    worker = Worker(adapter)
    await worker.write({"type": "ready", "protocol": "bridge.v1", "pid": __import__("os").getpid()})
    pending: dict[str, asyncio.Task[None]] = {}
    while True:
        raw = await asyncio.to_thread(sys.stdin.buffer.readline)
        if not raw:
            break
        if len(raw) > MAX_REQUEST_BYTES:
            await worker.write(
                {
                    "requestId": None,
                    "ok": False,
                    "error": {
                        "code": "PAYLOAD_TOO_LARGE",
                        "message": "bridge request exceeds 1 MiB",
                        "retryable": False,
                    },
                }
            )
            continue
        try:
            request = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            await worker.write(
                {
                    "requestId": None,
                    "ok": False,
                    "error": {
                        "code": "INVALID_ARGUMENT",
                        "message": "invalid NDJSON request",
                        "retryable": False,
                    },
                }
            )
            continue
        task_id = str(request.get("requestId") or "").strip()
        if request.get("type") == "cancel":
            target = pending.get(task_id)
            # Worker.handle sends the terminal reply after releasing its semaphore.
            if target and not target.done() and not target.cancelling():
                target.cancel()
            continue
        task = asyncio.create_task(worker.handle(request))
        pending[task_id] = task
        task.add_done_callback(lambda _task, key=task_id: pending.pop(key, None))
        # A buffered read can complete without yielding. Let handle enter its
        # cancellation guard before a subsequent cancel or EOF can stop it.
        await asyncio.sleep(0)
    if pending:
        # The parent has closed the pipe. Do not keep provider calls running until their deadlines.
        for task in pending.values():
            if not task.done() and not task.cancelling():
                task.cancel()
        await asyncio.gather(*pending.values(), return_exceptions=True)


def main() -> None:
    asyncio.run(_main())


if __name__ == "__main__":
    main()
