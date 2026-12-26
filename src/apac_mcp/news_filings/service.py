"""News and filings service layer."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from email.utils import parsedate_to_datetime
from html import unescape
import re
from typing import Any
from urllib.parse import quote_plus

import feedparser
import httpx

from apac_mcp.shared.config import FeedConfig, Settings
from apac_mcp.shared.fixtures import MOCK_FILINGS, MOCK_HEADLINES
from apac_mcp.shared.http import ExternalAPIError, fetch_json, fetch_text

NEWS_SOURCE_MODES = {"hybrid", "api", "browser"}


def _parse_feed_timestamp(entry: dict[str, Any]) -> str | None:
    candidate = entry.get("published") or entry.get("updated")
    if not candidate:
        return None
    try:
        return parsedate_to_datetime(candidate).astimezone(UTC).isoformat()
    except (TypeError, ValueError, IndexError):
        return None


def _normalize_timestamp(value: str | None) -> str | None:
    if not value:
        return None
    raw_value = value.strip()
    for fmt in ("%Y%m%dT%H%M%S", "%Y%m%dT%H%M", "%Y%m%d"):
        try:
            return datetime.strptime(raw_value, fmt).replace(tzinfo=UTC).isoformat()
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(raw_value.replace("Z", "+00:00")).astimezone(
            UTC
        ).isoformat()
    except ValueError:
        return raw_value


def _normalize_exchange_code(value: str) -> str:
    raw_value = value.strip().upper()
    aliases = {
        "HK": "HKEX",
        "SEHK": "HKEX",
        "HKG": "HKEX",
    }
    return aliases.get(raw_value, raw_value)


def _normalize_source_mode(value: str | None) -> str:
    raw = str(value or "hybrid").strip().lower() or "hybrid"
    return raw if raw in NEWS_SOURCE_MODES else "hybrid"


def _clean_text(value: str | None) -> str:
    if not value:
        return ""
    cleaned = re.sub(r"<[^>]+>", " ", unescape(str(value)))
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


class NewsFilingsService:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    async def get_headlines(
        self,
        *,
        region: str = "apac",
        limit: int = 10,
        query: str | None = None,
        source_mode: str = "hybrid",
    ) -> dict[str, Any]:
        mode = _normalize_source_mode(source_mode)
        use_api = mode in {"hybrid", "api"}
        use_browser = mode in {"hybrid", "browser"}
        items: list[dict[str, Any]] = []

        if self.settings.provider == "mock":
            items.extend(self._filter_mock_headlines(region=region, query=query))
        elif use_api:
            if self.settings.finnhub_api_key:
                try:
                    items.extend(await self._get_finnhub_general_news())
                except Exception:  # noqa: BLE001
                    pass
            if self.settings.alpha_vantage_api_key:
                try:
                    items.extend(await self._get_alpha_vantage_news())
                except Exception:  # noqa: BLE001
                    pass

        if use_api and self.settings.news_feeds:
            try:
                items.extend(await self._read_feed_group(self.settings.news_feeds))
            except Exception:  # noqa: BLE001
                pass

        if (
            self.settings.provider != "mock"
            and use_browser
            and self.settings.browser_news_enabled
        ):
            browser_query_budget = 3
            if mode == "hybrid" and len(items) >= max(limit, 6):
                browser_query_budget = 1
            items.extend(
                await self._search_news_with_browser(
                    region=region,
                    query=query,
                    max_queries=browser_query_budget,
                )
            )

        if query:
            lowered = query.lower()
            items = [
                item
                for item in items
                if lowered in item.get("headline", "").lower()
                or lowered in item.get("summary", "").lower()
                or lowered in " ".join(item.get("related", [])).lower()
            ]

        items = [self._sanitize_item(item) for item in self._dedupe_items(items)]
        filtered = [item for item in items if item.get("region", region) == region]
        filtered.sort(key=lambda item: item.get("published_at") or "", reverse=True)
        return {
            "region": region,
            "source_mode": mode,
            "count": min(limit, len(filtered)),
            "headlines": filtered[:limit],
            "source_count": len({item.get("source") for item in filtered[:limit]}),
        }

    async def get_company_news(
        self,
        symbol: str,
        *,
        from_date: str | None = None,
        to_date: str | None = None,
        limit: int = 10,
        source_mode: str = "hybrid",
    ) -> dict[str, Any]:
        mode = _normalize_source_mode(source_mode)
        use_api = mode in {"hybrid", "api"}
        use_browser = mode in {"hybrid", "browser"}
        symbol = symbol.upper()
        collected: list[dict[str, Any]] = []
        if self.settings.provider == "mock":
            items = [
                item
                for item in MOCK_HEADLINES
                if symbol in {value.upper() for value in item.get("related", [])}
            ]
            return {
                "symbol": symbol,
                "source_mode": mode,
                "count": len(items[:limit]),
                "headlines": items[:limit],
            }

        if use_api and self.settings.finnhub_api_key:
            start = from_date or (date.today() - timedelta(days=7)).isoformat()
            end = to_date or date.today().isoformat()
            try:
                async with httpx.AsyncClient(timeout=20) as client:
                    payload = await fetch_json(
                        client,
                        "https://finnhub.io/api/v1/company-news",
                        params={
                            "symbol": symbol,
                            "from": start,
                            "to": end,
                            "token": self.settings.finnhub_api_key,
                        },
                    )
                collected.extend(
                    [
                        {
                            "id": str(item.get("id")),
                            "headline": item.get("headline"),
                            "summary": item.get("summary"),
                            "source": item.get("source"),
                            "url": item.get("url"),
                            "published_at": datetime.fromtimestamp(
                                item["datetime"], tz=UTC
                            ).isoformat()
                            if item.get("datetime")
                            else None,
                            "related": [
                                value for value in item.get("related", "").split(",") if value
                            ],
                        }
                        for item in payload
                    ]
                )
            except Exception:  # noqa: BLE001
                pass

            if not collected:
                try:
                    collected.extend(
                        await self._get_yahoo_company_news(symbol, limit=max(limit, 20))
                    )
                except Exception:  # noqa: BLE001
                    pass

            if not collected and self.settings.news_feeds:
                try:
                    collected.extend(
                        await self._search_company_news_in_config_feeds(
                            symbol, limit=max(limit, 20)
                        )
                    )
                except Exception:  # noqa: BLE001
                    pass

        if (
            self.settings.provider != "mock"
            and use_browser
            and self.settings.browser_news_enabled
        ):
            collected.extend(
                await self._search_news_with_browser(
                    region="apac",
                    query=f"{symbol} stock market news",
                    forced_related=[symbol],
                    max_queries=1,
                )
            )

        deduped = [self._sanitize_item(item) for item in self._dedupe_items(collected)]
        deduped.sort(key=lambda item: item.get("published_at") or "", reverse=True)
        payload: dict[str, Any] = {
            "symbol": symbol,
            "source_mode": mode,
            "count": len(deduped[:limit]),
            "headlines": deduped[:limit],
        }
        if not deduped:
            payload["warning"] = (
                "No company news found from configured API/feed/browser sources."
            )
        return payload

    async def get_filings(self, exchange: str, limit: int = 10) -> dict[str, Any]:
        exchange = _normalize_exchange_code(exchange)
        if self.settings.provider == "mock":
            items = [item for item in MOCK_FILINGS if item["exchange"] == exchange]
            return {"exchange": exchange, "count": len(items[:limit]), "filings": items[:limit]}

        if not self.settings.filings_feeds:
            raise ExternalAPIError(
                "No filings feeds configured. Set APAC_FILINGS_FEEDS_JSON or use mock mode."
            )

        items = await self._read_feed_group(self.settings.filings_feeds)
        filtered = [
            item for item in items if (item.get("exchange") or "").upper() == exchange
        ]
        filtered.sort(key=lambda item: item.get("published_at") or "", reverse=True)
        return {"exchange": exchange, "count": len(filtered[:limit]), "filings": filtered[:limit]}

    def _filter_mock_headlines(
        self, *, region: str, query: str | None = None
    ) -> list[dict[str, Any]]:
        items = [item for item in MOCK_HEADLINES if item.get("region") == region]
        if not query:
            return items
        lowered = query.lower()
        return [
            item
            for item in items
            if lowered in item["headline"].lower() or lowered in item["summary"].lower()
        ]

    async def _get_finnhub_general_news(self) -> list[dict[str, Any]]:
        async with httpx.AsyncClient(timeout=20) as client:
            payload = await fetch_json(
                client,
                "https://finnhub.io/api/v1/news",
                params={"category": "general", "token": self.settings.finnhub_api_key},
            )
        return [
            {
                "id": str(item.get("id")),
                "headline": item.get("headline"),
                "summary": item.get("summary"),
                "source": item.get("source"),
                "region": "apac" if self._looks_apac(item) else "global",
                "category": "general",
                "url": item.get("url"),
                "published_at": datetime.fromtimestamp(item["datetime"], tz=UTC).isoformat()
                if item.get("datetime")
                else None,
                "related": [value for value in item.get("related", "").split(",") if value],
            }
            for item in payload
        ]

    async def _get_alpha_vantage_news(self) -> list[dict[str, Any]]:
        async with httpx.AsyncClient(timeout=20) as client:
            payload = await fetch_json(
                client,
                "https://www.alphavantage.co/query",
                params={
                    "function": "NEWS_SENTIMENT",
                    "topics": "financial_markets",
                    "apikey": self.settings.alpha_vantage_api_key,
                    "limit": 20,
                },
            )
        return [
            {
                "id": item.get("url"),
                "headline": item.get("title"),
                "summary": item.get("summary"),
                "source": item.get("source"),
                "region": "apac"
                if self._looks_apac({"headline": item.get("title"), "summary": item.get("summary")})
                else "global",
                "category": "general",
                "url": item.get("url"),
                "published_at": _normalize_timestamp(item.get("time_published")),
                "related": [
                    ticker["ticker"]
                    for ticker in item.get("ticker_sentiment", [])
                    if ticker.get("ticker")
                ],
            }
            for item in payload.get("feed", [])
        ]

    async def _search_news_with_browser(
        self,
        *,
        region: str,
        query: str | None,
        forced_related: list[str] | None = None,
        max_queries: int = 3,
    ) -> list[dict[str, Any]]:
        queries = self._build_browser_queries(query, max_queries=max_queries)
        if not queries:
            return []
        items: list[dict[str, Any]] = []
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
            for search_query in queries:
                feed_url = self._build_google_news_search_feed_url(search_query)
                try:
                    body = await fetch_text(client, feed_url)
                except Exception:  # noqa: BLE001
                    continue
                parsed = feedparser.parse(body)
                for entry in parsed.entries[:20]:
                    detected_region = (
                        region
                        if region != "apac"
                        else ("apac" if self._looks_apac(entry) else "global")
                    )
                    items.append(
                        {
                            "id": entry.get("id") or entry.get("link"),
                            "headline": _clean_text(entry.get("title")),
                            "title": _clean_text(entry.get("title")),
                            "summary": _clean_text(
                                entry.get("summary") or entry.get("description")
                            ),
                            "source": "OpenClaw Browser Search",
                            "region": detected_region,
                            "category": "news",
                            "url": entry.get("link"),
                            "published_at": _parse_feed_timestamp(entry),
                            "related": forced_related or [],
                        }
                    )
        return self._dedupe_items(items)

    async def _get_yahoo_company_news(
        self, symbol: str, *, limit: int = 20
    ) -> list[dict[str, Any]]:
        aliases = self._build_company_symbol_aliases(symbol)
        if not aliases:
            return []
        collected: list[dict[str, Any]] = []
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
            for alias in aliases[:3]:
                feed_url = f"https://finance.yahoo.com/rss/headline?s={quote_plus(alias)}"
                try:
                    body = await fetch_text(
                        client,
                        feed_url,
                        headers={"User-Agent": "Mozilla/5.0"},
                    )
                except Exception:  # noqa: BLE001
                    continue
                parsed = feedparser.parse(body)
                for entry in parsed.entries[: max(1, limit)]:
                    collected.append(
                        {
                            "id": entry.get("id") or entry.get("link"),
                            "headline": _clean_text(entry.get("title")),
                            "title": _clean_text(entry.get("title")),
                            "summary": _clean_text(
                                entry.get("summary") or entry.get("description")
                            ),
                            "source": "Yahoo Finance RSS",
                            "region": (
                                "apac" if self._looks_apac(entry) else "global"
                            ),
                            "category": "news",
                            "url": entry.get("link"),
                            "published_at": _parse_feed_timestamp(entry),
                            "related": [symbol],
                        }
                    )
        return self._dedupe_items(collected)

    async def _search_company_news_in_config_feeds(
        self, symbol: str, *, limit: int = 20
    ) -> list[dict[str, Any]]:
        if not self.settings.news_feeds:
            return []
        items = await self._read_feed_group(self.settings.news_feeds)
        aliases = [alias.lower() for alias in self._build_company_symbol_aliases(symbol)]
        matched: list[dict[str, Any]] = []
        for item in items:
            corpus = " ".join(
                [
                    str(item.get("headline") or ""),
                    str(item.get("summary") or ""),
                    str(item.get("title") or ""),
                    str(item.get("url") or ""),
                ]
            ).lower()
            if aliases and not any(alias and alias in corpus for alias in aliases):
                continue
            enriched = dict(item)
            related = list(enriched.get("related") or [])
            if symbol not in related:
                related.append(symbol)
            enriched["related"] = related
            matched.append(enriched)
            if len(matched) >= max(1, limit):
                break
        return matched

    def _build_company_symbol_aliases(self, symbol: str) -> list[str]:
        normalized = str(symbol or "").strip().upper()
        if not normalized:
            return []
        aliases: list[str] = [normalized]
        mapping = self.settings.live_symbol_map.get(normalized) or {}
        for provider_key in ("yahoo", "finnhub", "alpha_vantage"):
            mapped = str(mapping.get(provider_key) or "").strip()
            if mapped and mapped.upper() not in {value.upper() for value in aliases}:
                aliases.append(mapped)
        if "." in normalized:
            root_symbol = normalized.split(".", 1)[0].strip()
            if root_symbol and root_symbol.upper() not in {
                value.upper() for value in aliases
            }:
                aliases.append(root_symbol)
        return aliases

    def _build_browser_queries(self, query: str | None, *, max_queries: int) -> list[str]:
        queries: list[str] = []
        if query and query.strip():
            queries.append(query.strip())
        for item in self.settings.browser_news_queries:
            value = str(item or "").strip()
            if value and value not in queries:
                queries.append(value)
        if not queries:
            queries.extend(
                [
                    "APAC stock market",
                    "Hong Kong stocks",
                    "Nikkei 225",
                ]
            )
        return queries[: max(1, max_queries)]

    def _build_google_news_search_feed_url(self, query: str) -> str:
        encoded = quote_plus(query)
        return (
            "https://news.google.com/rss/search"
            f"?q={encoded}&hl=en-US&gl=US&ceid=US:en"
        )

    async def _read_feed_group(self, feeds: list[FeedConfig]) -> list[dict[str, Any]]:
        items = []
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
            for feed in feeds:
                body = await fetch_text(client, feed.url)
                parsed = feedparser.parse(body)
                items.extend(self._entries_from_feed(feed, parsed.entries))
        return items

    def _dedupe_items(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        deduped: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in items:
            marker = (
                str(item.get("id") or "").strip().lower()
                or str(item.get("url") or "").strip().lower()
                or str(item.get("headline") or "").strip().lower()
            )
            if not marker:
                continue
            if marker in seen:
                continue
            seen.add(marker)
            deduped.append(item)
        return deduped

    def _entries_from_feed(
        self, feed: FeedConfig, entries: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        items = []
        for entry in entries:
            items.append(
                {
                    "id": entry.get("id") or entry.get("link"),
                    "headline": _clean_text(entry.get("title")),
                    "title": _clean_text(entry.get("title")),
                    "summary": _clean_text(entry.get("summary") or entry.get("description")),
                    "source": feed.name,
                    "region": feed.region,
                    "category": feed.kind,
                    "exchange": feed.exchange,
                    "url": entry.get("link"),
                    "published_at": _parse_feed_timestamp(entry),
                    "related": [],
                }
            )
        return items

    def _sanitize_item(self, item: dict[str, Any]) -> dict[str, Any]:
        normalized = dict(item)
        normalized["headline"] = _clean_text(
            normalized.get("headline") or normalized.get("title")
        )
        normalized["title"] = _clean_text(
            normalized.get("title") or normalized.get("headline")
        )
        normalized["summary"] = _clean_text(normalized.get("summary"))[:800]
        normalized["source"] = _clean_text(normalized.get("source")) or "Unknown"
        normalized["url"] = str(normalized.get("url") or "").strip() or None
        return normalized

    def _looks_apac(self, item: dict[str, Any]) -> bool:
        corpus = " ".join(
            str(value or "")
            for value in [item.get("headline"), item.get("summary"), item.get("source")]
        ).lower()
        keywords = [
            "asia",
            "apac",
            "china",
            "hong kong",
            "japan",
            "tokyo",
            "singapore",
            "australia",
            "india",
            "taiwan",
            "korea",
        ]
        return any(keyword in corpus for keyword in keywords)
