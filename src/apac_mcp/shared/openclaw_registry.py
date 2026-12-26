"""Shared OpenClaw task and market configuration loaders."""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[3]
CONFIG_DIR = ROOT / "config" / "openclaw"
TASK_REGISTRY_PATH = CONFIG_DIR / "task-registry.json"
LIVE_MARKET_CONFIG_PATH = CONFIG_DIR / "live-market-config.json"
SKILLS_DIR = ROOT / "skills"


def _load_json_object(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    payload = json.loads(path.read_text("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError(f"{path} must contain a JSON object.")
    return payload


def _normalize_string_list(raw_items: Any) -> list[str]:
    if not isinstance(raw_items, list):
        return []
    normalized: list[str] = []
    for item in raw_items:
        value = str(item or "").strip()
        if value and value not in normalized:
            normalized.append(value)
    return normalized


def _normalize_feed_configs(raw_items: Any, default_kind: str) -> list[dict[str, Any]]:
    if not isinstance(raw_items, list):
        return []
    feeds: list[dict[str, Any]] = []
    for raw_item in raw_items:
        if not isinstance(raw_item, dict):
            continue
        name = str(raw_item.get("name") or "").strip()
        url = str(raw_item.get("url") or "").strip()
        if not name or not url:
            continue
        kind = str(raw_item.get("kind") or default_kind).strip() or default_kind
        region = str(raw_item.get("region") or "apac").strip() or "apac"
        exchange_raw = raw_item.get("exchange")
        exchange = str(exchange_raw).strip().upper() if exchange_raw else None
        feeds.append(
            {
                "name": name,
                "kind": kind,
                "url": url,
                "region": region,
                "exchange": exchange,
            }
        )
    return feeds


def _normalize_browser_news(raw_value: Any) -> dict[str, Any]:
    if not isinstance(raw_value, dict):
        return {"enabled": True, "queries": []}
    enabled = raw_value.get("enabled")
    normalized_enabled = True if enabled is None else bool(enabled)
    queries: list[str] = []
    for raw_query in raw_value.get("queries") or []:
        value = str(raw_query or "").strip()
        if value and value not in queries:
            queries.append(value)
    return {"enabled": normalized_enabled, "queries": queries}


@lru_cache(maxsize=1)
def get_openclaw_task_registry() -> dict[str, dict[str, Any]]:
    payload = _load_json_object(TASK_REGISTRY_PATH)
    raw_tasks = payload.get("tasks")
    if not isinstance(raw_tasks, dict):
        return {}

    tasks: dict[str, dict[str, Any]] = {}
    for raw_name, raw_config in raw_tasks.items():
        task_name = str(raw_name or "").strip()
        if not task_name or not isinstance(raw_config, dict):
            continue
        handler = str(raw_config.get("handler") or "").strip()
        skill = str(raw_config.get("skill") or "").strip()
        if not handler or not skill:
            continue
        tasks[task_name] = {
            "handler": handler,
            "skill": skill,
            "description": str(raw_config.get("description") or "").strip(),
            "legacy_skills": _normalize_string_list(raw_config.get("legacy_skills")),
            "auxiliary_skills": _normalize_string_list(
                raw_config.get("auxiliary_skills")
            ),
        }
    return tasks


@lru_cache(maxsize=1)
def get_openclaw_live_market_config() -> dict[str, Any]:
    payload = _load_json_object(LIVE_MARKET_CONFIG_PATH)

    default_market_snapshot: list[dict[str, Any]] = []
    for item in payload.get("default_market_snapshot") or []:
        if not isinstance(item, dict) or not item.get("symbol"):
            continue
        default_market_snapshot.append(
            {
                "symbol": str(item["symbol"]).strip().upper(),
                "display_name": str(
                    item.get("display_name") or item.get("symbol") or ""
                ).strip(),
                "market": str(item.get("market") or "").strip().upper() or None,
                "currency": str(item.get("currency") or "").strip().upper() or None,
            }
        )

    live_symbol_map: dict[str, dict[str, Any]] = {}
    raw_symbol_map = payload.get("live_symbol_map") or {}
    if isinstance(raw_symbol_map, dict):
        for raw_symbol, raw_mapping in raw_symbol_map.items():
            symbol = str(raw_symbol or "").strip().upper()
            if not symbol or not isinstance(raw_mapping, dict):
                continue
            live_symbol_map[symbol] = {
                str(key): value for key, value in raw_mapping.items() if value is not None
            }

    proxy_sector_boards: dict[str, dict[str, Any]] = {}
    raw_proxy_boards = payload.get("proxy_sector_boards") or {}
    if isinstance(raw_proxy_boards, dict):
        for raw_market, raw_definition in raw_proxy_boards.items():
            market = str(raw_market or "").strip().upper()
            if not market or not isinstance(raw_definition, dict):
                continue
            groups: list[dict[str, Any]] = []
            for raw_group in raw_definition.get("groups") or []:
                if not isinstance(raw_group, dict):
                    continue
                members: list[dict[str, str]] = []
                for raw_member in raw_group.get("members") or []:
                    if not isinstance(raw_member, dict):
                        continue
                    symbol = str(raw_member.get("symbol") or "").strip().upper()
                    if not symbol:
                        continue
                    members.append(
                        {
                            "label": str(
                                raw_member.get("label") or raw_member.get("symbol") or symbol
                            ).strip(),
                            "symbol": symbol,
                        }
                    )
                if not members:
                    continue
                groups.append(
                    {
                        "name": str(raw_group.get("name") or market).strip(),
                        "members": members,
                    }
                )
            if not groups:
                continue
            proxy_sector_boards[market] = {
                "market_name": str(raw_definition.get("market_name") or market).strip(),
                "groups": groups,
            }

    return {
        "default_market_snapshot": default_market_snapshot,
        "live_symbol_map": live_symbol_map,
        "proxy_sector_boards": proxy_sector_boards,
        "default_news_feeds": _normalize_feed_configs(
            payload.get("default_news_feeds"), "news"
        ),
        "default_filings_feeds": _normalize_feed_configs(
            payload.get("default_filings_feeds"), "filings"
        ),
        "browser_news": _normalize_browser_news(payload.get("browser_news")),
    }


@lru_cache(maxsize=1)
def get_openclaw_skill_directories() -> list[str]:
    if not SKILLS_DIR.exists():
        return []
    skills: list[str] = []
    for path in sorted(SKILLS_DIR.iterdir()):
        if path.is_dir() and (path / "SKILL.md").exists():
            skills.append(path.name)
    return skills


@lru_cache(maxsize=1)
def get_expected_openclaw_skills() -> list[str]:
    expected: list[str] = []
    for config in get_openclaw_task_registry().values():
        for skill_name in [config.get("skill"), *(config.get("auxiliary_skills") or [])]:
            value = str(skill_name or "").strip()
            if value and value not in expected:
                expected.append(value)
    return expected
