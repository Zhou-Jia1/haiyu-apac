"""Shared configuration for APAC MCP servers."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

from apac_mcp.shared.openclaw_registry import get_openclaw_live_market_config


@dataclass(slots=True)
class FeedConfig:
    name: str
    kind: str
    url: str
    region: str = "apac"
    exchange: str | None = None


@dataclass(slots=True)
class Settings:
    provider: str = "mock"
    finnhub_api_key: str | None = None
    alpha_vantage_api_key: str | None = None
    tushare_token: str | None = None
    news_feeds: list[FeedConfig] = field(default_factory=list)
    filings_feeds: list[FeedConfig] = field(default_factory=list)
    default_market_snapshot: list[dict[str, Any]] = field(default_factory=list)
    live_symbol_map: dict[str, dict[str, Any]] = field(default_factory=dict)
    proxy_sector_boards: dict[str, dict[str, Any]] = field(default_factory=dict)
    browser_news_enabled: bool = True
    browser_news_queries: list[str] = field(default_factory=list)


def _parse_json_list(raw_value: str | None) -> list[dict[str, Any]]:
    if not raw_value:
        return []
    value = json.loads(raw_value)
    if not isinstance(value, list):
        raise ValueError("Expected a JSON list.")
    return [item for item in value if isinstance(item, dict)]


def _parse_feeds(raw_value: str | None, default_kind: str) -> list[FeedConfig]:
    return _parse_feed_items(_parse_json_list(raw_value), default_kind)


def _parse_bool(raw_value: str | None, default_value: bool) -> bool:
    if raw_value is None:
        return default_value
    normalized = raw_value.strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    return default_value


def _parse_string_list(raw_value: str | None) -> list[str]:
    values: list[str] = []
    for item in _parse_json_list(raw_value):
        value = str(item.get("value") or item.get("query") or item.get("name") or "").strip()
        if value and value not in values:
            values.append(value)
    if values:
        return values
    if not raw_value:
        return []
    parsed = json.loads(raw_value)
    if isinstance(parsed, list):
        direct: list[str] = []
        for item in parsed:
            value = str(item or "").strip()
            if value and value not in direct:
                direct.append(value)
        return direct
    return []


def _parse_feed_items(
    raw_items: list[dict[str, Any]] | Any, default_kind: str
) -> list[FeedConfig]:
    feeds = []
    if not isinstance(raw_items, list):
        return feeds
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        if "name" not in item or "url" not in item:
            continue
        feeds.append(
            FeedConfig(
                name=str(item["name"]),
                kind=str(item.get("kind", default_kind)),
                url=str(item["url"]),
                region=str(item.get("region", "apac")),
                exchange=str(item["exchange"]).strip().upper()
                if item.get("exchange")
                else None,
            )
        )
    return feeds


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    # Older python-dotenv releases do not honor this flag themselves.
    if not _parse_bool(os.getenv("PYTHON_DOTENV_DISABLED"), False):
        load_dotenv(Path.cwd() / ".env")
    live_market_config = get_openclaw_live_market_config()
    env_news_feeds = _parse_feeds(os.getenv("APAC_NEWS_FEEDS_JSON"), "news")
    env_filings_feeds = _parse_feeds(os.getenv("APAC_FILINGS_FEEDS_JSON"), "filings")
    default_news_feeds = _parse_feed_items(
        live_market_config.get("default_news_feeds"), "news"
    )
    default_filings_feeds = _parse_feed_items(
        live_market_config.get("default_filings_feeds"), "filings"
    )
    browser_news_defaults = live_market_config.get("browser_news") or {}
    default_browser_enabled = bool(browser_news_defaults.get("enabled", True))
    default_browser_queries = [
        str(item or "").strip()
        for item in (browser_news_defaults.get("queries") or [])
        if str(item or "").strip()
    ]
    env_browser_queries = _parse_string_list(
        os.getenv("APAC_BROWSER_NEWS_QUERIES_JSON")
    )
    raw_symbol_map = os.getenv("APAC_LIVE_SYMBOL_MAP_JSON")
    symbol_map = json.loads(raw_symbol_map) if raw_symbol_map else {}
    if not isinstance(symbol_map, dict):
        raise ValueError("APAC_LIVE_SYMBOL_MAP_JSON must be a JSON object.")
    merged_symbol_map = {
        str(key).upper(): value
        for key, value in (live_market_config.get("live_symbol_map") or {}).items()
        if isinstance(value, dict)
    }
    merged_symbol_map.update(
        {
            str(key).upper(): value
            for key, value in symbol_map.items()
            if isinstance(value, dict)
        }
    )
    default_market_snapshot = _parse_json_list(
        os.getenv("APAC_DEFAULT_MARKET_SNAPSHOT_JSON")
    ) or list(live_market_config.get("default_market_snapshot") or [])
    return Settings(
        provider=os.getenv("APAC_MCP_PROVIDER", "mock").strip().lower() or "mock",
        finnhub_api_key=os.getenv("FINNHUB_API_KEY") or None,
        alpha_vantage_api_key=os.getenv("ALPHA_VANTAGE_API_KEY") or None,
        tushare_token=os.getenv("TUSHARE_TOKEN") or None,
        news_feeds=env_news_feeds or default_news_feeds,
        filings_feeds=env_filings_feeds or default_filings_feeds,
        default_market_snapshot=default_market_snapshot,
        live_symbol_map=merged_symbol_map,
        proxy_sector_boards={
            str(key).upper(): value
            for key, value in (live_market_config.get("proxy_sector_boards") or {}).items()
            if isinstance(value, dict)
        },
        browser_news_enabled=_parse_bool(
            os.getenv("APAC_BROWSER_NEWS_ENABLED"), default_browser_enabled
        ),
        browser_news_queries=env_browser_queries or default_browser_queries,
    )
