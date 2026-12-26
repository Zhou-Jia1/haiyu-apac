"""Market data service layer."""

from __future__ import annotations

import asyncio
import hashlib
import json
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote as urlquote

import httpx

from apac_mcp.shared.config import Settings
from apac_mcp.shared.fixtures import (
    MOCK_FX,
    MOCK_QUOTES,
    MOCK_SECTOR_BOARDS,
    MOCK_TREND_SIGNALS,
)
from apac_mcp.shared.http import ExternalAPIError, fetch_json


TUSHARE_API_URL = "http://api.tushare.pro"
SHANGHAI_TZ = timezone(timedelta(hours=8))
ROOT = Path(__file__).resolve().parents[3]
CACHE_DIR = ROOT / "data" / "market-cache"


class MarketDataService:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    async def get_quote(
        self,
        symbol: str,
        *,
        market: str | None = None,
        display_name: str | None = None,
        currency: str | None = None,
    ) -> dict[str, Any]:
        symbol_key = symbol.upper()
        provider = self.settings.provider
        provider_errors: list[str] = []

        if provider == "mock":
            fixture = MOCK_QUOTES.get(symbol_key)
            if not fixture:
                raise ExternalAPIError(f"Mock quote not found for symbol '{symbol}'.")
            return fixture

        for provider_name in self._quote_provider_order(symbol_key, market):
            if provider_name == "tushare":
                if not self.settings.tushare_token or not self._supports_tushare_quote(symbol_key, market):
                    continue
                try:
                    return await self._get_tushare_quote(
                        symbol_key,
                        market=market,
                        display_name=display_name,
                        currency=currency,
                    )
                except Exception as exc:  # noqa: BLE001
                    provider_errors.append(f"tushare: {exc}")
                continue

            if provider_name == "yahoo":
                try:
                    return await self._get_yahoo_quote(
                        symbol_key,
                        market=market,
                        display_name=display_name,
                        currency=currency,
                    )
                except Exception as exc:  # noqa: BLE001
                    provider_errors.append(f"yahoo: {exc}")
                continue

            if provider_name == "finnhub":
                if not self.settings.finnhub_api_key:
                    continue
                try:
                    return await self._get_finnhub_quote(
                        symbol_key, market, display_name, currency
                    )
                except Exception as exc:  # noqa: BLE001
                    provider_errors.append(f"finnhub: {exc}")
                continue

            if provider_name == "alpha_vantage":
                if not self.settings.alpha_vantage_api_key:
                    continue
                try:
                    return await self._get_alpha_vantage_quote(
                        symbol_key, market, display_name, currency
                    )
                except Exception as exc:  # noqa: BLE001
                    provider_errors.append(f"alpha_vantage: {exc}")

        if provider_errors:
            raise ExternalAPIError("; ".join(provider_errors))

        raise ExternalAPIError(
            "No live quote provider configured. Set FINNHUB_API_KEY, "
            "ALPHA_VANTAGE_API_KEY, TUSHARE_TOKEN, or APAC_MCP_PROVIDER=mock."
        )

    async def get_market_snapshot(
        self,
        *,
        region: str = "apac",
        instruments: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        requested = (
            instruments
            or self.settings.default_market_snapshot
            or []
        )
        quotes: list[dict[str, Any]] = []
        errors: list[dict[str, Any]] = []

        for instrument in requested:
            try:
                quote = await self.get_quote(
                    instrument["symbol"],
                    market=instrument.get("market"),
                    display_name=instrument.get("display_name"),
                    currency=instrument.get("currency"),
                )
                quotes.append(quote)
            except Exception as exc:  # noqa: BLE001
                errors.append(
                    {
                        "symbol": instrument.get("symbol"),
                        "market": instrument.get("market"),
                        "error": str(exc),
                    }
                )

        if not quotes:
            return {
                "region": region,
                "as_of": datetime.now(UTC).replace(microsecond=0).isoformat(),
                "count": 0,
                "advancers": 0,
                "decliners": 0,
                "leaders": [],
                "laggards": [],
                "quotes": [],
                "errors": errors,
                "coverage": "none",
            }

        gainers = [item for item in quotes if float(item.get("change_percent") or 0) >= 0]
        losers = [item for item in quotes if float(item.get("change_percent") or 0) < 0]
        sorted_quotes = sorted(
            quotes,
            key=lambda item: float(item.get("change_percent") or 0),
            reverse=True,
        )
        leaders = sorted_quotes[: min(2, len(sorted_quotes))]
        laggards = sorted_quotes[-2:] if len(sorted_quotes) > 1 else []
        return {
            "region": region,
            "as_of": datetime.now(UTC).replace(microsecond=0).isoformat(),
            "count": len(quotes),
            "advancers": len(gainers),
            "decliners": len(losers),
            "leaders": leaders,
            "laggards": laggards,
            "quotes": quotes,
            "errors": errors,
            "coverage": "full" if not errors else "partial",
        }

    async def get_sector_snapshot(self, *, region: str = "apac") -> dict[str, Any]:
        error = None
        if self.settings.provider == "mock":
            boards = MOCK_SECTOR_BOARDS
            coverage = "full"
            unsupported_markets: list[str] = []
            source = "mock"
        else:
            boards = []
            errors: list[str] = []
            if self.settings.tushare_token:
                try:
                    boards.extend(await self._get_tushare_sector_boards())
                except Exception as exc:  # noqa: BLE001
                    errors.append(str(exc))
            try:
                boards.extend(await self._get_proxy_sector_boards())
            except Exception as exc:  # noqa: BLE001
                errors.append(str(exc))
            expected_markets = self._expected_live_markets()
            present_markets = {str(board.get("market") or "").upper() for board in boards}
            unsupported_markets = sorted(expected_markets - present_markets)
            coverage = (
                "full"
                if expected_markets and expected_markets.issubset(present_markets)
                else "partial" if boards else "none"
            )
            source = self._live_source_label(present_markets)
            error = "; ".join(errors) if errors else None

        flattened = [
            {**sector, "market": board["market"], "market_name": board["market_name"]}
            for board in boards
            for sector in board.get("sectors", [])
        ]
        leaders = sorted(
            flattened, key=lambda item: float(item.get("change_percent") or 0), reverse=True
        )[:5]
        laggards = sorted(
            flattened, key=lambda item: float(item.get("change_percent") or 0)
        )[:5]
        return {
            "region": region,
            "as_of": datetime.now(UTC).replace(microsecond=0).isoformat(),
            "board_count": len(boards),
            "boards": boards,
            "leaders": leaders,
            "laggards": laggards,
            "coverage": coverage,
            "unsupported_markets": unsupported_markets,
            "source": source,
            "error": error,
        }

    async def get_trend_snapshot(
        self,
        *,
        region: str = "apac",
        sector_snapshot: dict[str, Any] | None = None,
        market_snapshot: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        error = None
        if self.settings.provider == "mock":
            signals = MOCK_TREND_SIGNALS
            coverage = "full"
            unsupported_markets: list[str] = []
            source = "mock"
        else:
            try:
                signals = await self._get_live_trend_signals(
                    sector_snapshot=sector_snapshot,
                    market_snapshot=market_snapshot,
                )
                expected_markets = self._expected_live_markets()
                present_markets = {str(item.get("market") or "").upper() for item in signals}
                unsupported_markets = sorted(expected_markets - present_markets)
                coverage = (
                    "full"
                    if expected_markets and expected_markets.issubset(present_markets)
                    else "partial" if signals else "none"
                )
                source = self._live_source_label(present_markets)
            except Exception as exc:  # noqa: BLE001
                signals = self._build_live_trend_placeholders()
                coverage = "none"
                unsupported_markets = sorted(self._expected_live_markets())
                source = self.settings.provider
                error = str(exc)

        strongest = max(signals, key=lambda item: float(item.get("momentum") or 0), default=None)
        weakest = min(signals, key=lambda item: float(item.get("momentum") or 0), default=None)
        return {
            "region": region,
            "as_of": datetime.now(UTC).replace(microsecond=0).isoformat(),
            "signals": signals,
            "strongest": strongest,
            "weakest": weakest,
            "coverage": coverage,
            "unsupported_markets": unsupported_markets,
            "source": source,
            "error": error,
        }

    async def get_market_overview(
        self,
        *,
        region: str = "apac",
        instruments: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        snapshot = await self.get_market_snapshot(region=region, instruments=instruments)
        sectors = await self.get_sector_snapshot(region=region)
        trends = await self.get_trend_snapshot(
            region=region,
            sector_snapshot=sectors,
            market_snapshot=snapshot,
        )
        return {
            "region": region,
            "as_of": datetime.now(UTC).replace(microsecond=0).isoformat(),
            "snapshot": snapshot,
            "sectors": sectors,
            "trends": trends,
            "support": self._build_support_matrix(snapshot, sectors, trends),
        }

    async def get_fx(self, from_currency: str, to_currency: str) -> dict[str, Any]:
        from_currency = from_currency.upper()
        to_currency = to_currency.upper()

        if self.settings.provider == "mock":
            fixture = MOCK_FX.get((from_currency, to_currency))
            if not fixture:
                raise ExternalAPIError(
                    f"Mock FX quote not found for {from_currency}/{to_currency}."
                )
            return fixture

        if self.settings.alpha_vantage_api_key:
            async with httpx.AsyncClient(timeout=20) as client:
                payload = await fetch_json(
                    client,
                    "https://www.alphavantage.co/query",
                    params={
                        "function": "CURRENCY_EXCHANGE_RATE",
                        "from_currency": from_currency,
                        "to_currency": to_currency,
                        "apikey": self.settings.alpha_vantage_api_key,
                    },
                )
            rate = payload.get("Realtime Currency Exchange Rate", {})
            if not rate:
                raise ExternalAPIError("Alpha Vantage returned an empty FX payload.")
            return {
                "from_currency": from_currency,
                "to_currency": to_currency,
                "rate": float(rate["5. Exchange Rate"]),
                "timestamp": rate.get("6. Last Refreshed"),
                "source": "alpha_vantage",
            }

        raise ExternalAPIError(
            "FX lookup requires ALPHA_VANTAGE_API_KEY or APAC_MCP_PROVIDER=mock."
        )

    async def _get_finnhub_quote(
        self,
        symbol: str,
        market: str | None,
        display_name: str | None,
        currency: str | None,
    ) -> dict[str, Any]:
        provider_symbol = str(self._symbol_map(symbol).get("finnhub") or symbol)
        async with httpx.AsyncClient(timeout=20) as client:
            payload = await fetch_json(
                client,
                "https://finnhub.io/api/v1/quote",
                params={"symbol": provider_symbol, "token": self.settings.finnhub_api_key},
            )
        if not payload or not payload.get("c"):
            raise ExternalAPIError(f"Finnhub returned no quote for '{symbol}'.")
        timestamp = (
            datetime.fromtimestamp(payload["t"], tz=UTC).isoformat()
            if payload.get("t")
            else None
        )
        return {
            "symbol": symbol,
            "display_name": display_name or symbol,
            "market": market,
            "currency": currency,
            "price": payload["c"],
            "change": payload.get("d"),
            "change_percent": payload.get("dp"),
            "open": payload.get("o"),
            "high": payload.get("h"),
            "low": payload.get("l"),
            "previous_close": payload.get("pc"),
            "timestamp": timestamp,
            "source": "finnhub",
            "provider_symbol": provider_symbol,
        }

    async def _get_alpha_vantage_quote(
        self,
        symbol: str,
        market: str | None,
        display_name: str | None,
        currency: str | None,
    ) -> dict[str, Any]:
        provider_symbol = str(self._symbol_map(symbol).get("alpha_vantage") or symbol)
        async with httpx.AsyncClient(timeout=20) as client:
            payload = await fetch_json(
                client,
                "https://www.alphavantage.co/query",
                params={
                    "function": "GLOBAL_QUOTE",
                    "symbol": provider_symbol,
                    "apikey": self.settings.alpha_vantage_api_key,
                },
            )
        quote = payload.get("Global Quote", {})
        if not quote:
            raise ExternalAPIError(f"Alpha Vantage returned no quote for '{symbol}'.")
        return {
            "symbol": symbol,
            "display_name": display_name or symbol,
            "market": market,
            "currency": currency,
            "price": float(quote["05. price"]),
            "change": float(quote["09. change"]),
            "change_percent": float(quote["10. change percent"].rstrip("%")),
            "open": float(quote["02. open"]),
            "high": float(quote["03. high"]),
            "low": float(quote["04. low"]),
            "previous_close": float(quote["08. previous close"]),
            "timestamp": quote.get("07. latest trading day"),
            "source": "alpha_vantage",
            "provider_symbol": provider_symbol,
        }

    async def _get_yahoo_quote(
        self,
        symbol: str,
        market: str | None,
        display_name: str | None,
        currency: str | None,
    ) -> dict[str, Any]:
        provider_symbol = str(self._symbol_map(symbol).get("yahoo") or symbol)
        cache_key = f"quote:{provider_symbol}:{market or ''}:{display_name or symbol}:{currency or ''}"

        async def fetch_quote() -> dict[str, Any]:
            url = (
                "https://query1.finance.yahoo.com/v8/finance/chart/"
                f"{urlquote(provider_symbol, safe='')}"
            )
            async with httpx.AsyncClient(
                timeout=20,
                headers={"User-Agent": "Mozilla/5.0"},
            ) as client:
                payload = await fetch_json(
                    client,
                    url,
                    params={"interval": "1d", "range": "1mo"},
                )

            result = ((payload.get("chart") or {}).get("result") or [None])[0]
            if not result:
                raise ExternalAPIError(f"Yahoo Finance returned no chart for '{symbol}'.")

            meta = result.get("meta") or {}
            quote_data = ((result.get("indicators") or {}).get("quote") or [{}])[0]
            price = self._coerce_float(
                meta.get("regularMarketPrice"),
                self._last_numeric(quote_data.get("close")),
            )
            previous_close = self._coerce_float(
                meta.get("chartPreviousClose"),
                meta.get("previousClose"),
            )
            if price is None:
                raise ExternalAPIError(f"Yahoo Finance returned no price for '{symbol}'.")

            change = price - previous_close if previous_close not in (None, 0) else None
            change_percent = (
                round(change / previous_close * 100, 4)
                if change is not None and previous_close not in (None, 0)
                else None
            )
            market_time = meta.get("regularMarketTime")
            timestamp = (
                datetime.fromtimestamp(int(market_time), tz=UTC).isoformat()
                if market_time
                else None
            )
            return {
                "symbol": symbol,
                "display_name": (
                    display_name
                    or meta.get("shortName")
                    or meta.get("longName")
                    or symbol
                ),
                "market": market,
                "currency": currency or meta.get("currency"),
                "price": price,
                "change": change,
                "change_percent": change_percent,
                "open": self._last_numeric(quote_data.get("open")),
                "high": self._last_numeric(quote_data.get("high")),
                "low": self._last_numeric(quote_data.get("low")),
                "previous_close": previous_close,
                "volume": self._last_numeric(quote_data.get("volume")),
                "timestamp": timestamp,
                "source": "yahoo",
                "provider_symbol": provider_symbol,
            }

        return await self._get_cached_payload(
            namespace="yahoo_quote",
            key=cache_key,
            ttl_seconds=55,
            fetcher=fetch_quote,
        )

    async def _tushare_query(
        self,
        api_name: str,
        *,
        params: dict[str, Any] | None = None,
        fields: str | None = None,
    ) -> list[dict[str, Any]]:
        if not self.settings.tushare_token:
            raise ExternalAPIError("Tushare live mode requires TUSHARE_TOKEN.")

        payload: dict[str, Any] = {
            "api_name": api_name,
            "token": self.settings.tushare_token,
            "params": params or {},
        }
        if fields:
            payload["fields"] = fields

        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.post(TUSHARE_API_URL, json=payload)
            response.raise_for_status()
            data = response.json()

        if data.get("code") not in (0, None):
            raise ExternalAPIError(
                f"Tushare {api_name} failed: {data.get('msg') or data.get('code')}"
            )

        content = data.get("data") or {}
        field_names = content.get("fields") or []
        items = content.get("items") or []
        return [dict(zip(field_names, row, strict=False)) for row in items]

    def _supports_tushare_quote(self, symbol: str, market: str | None) -> bool:
        provider_symbol = self._symbol_map(symbol).get("tushare")
        return bool(provider_symbol) or (market or "").upper() == "CN"

    def _quote_provider_order(self, symbol: str, market: str | None) -> list[str]:
        configured = self._symbol_map(symbol).get("quote_providers")
        if isinstance(configured, list):
            normalized = []
            for item in configured:
                provider_name = str(item or "").strip().lower()
                if (
                    provider_name in {"tushare", "yahoo", "finnhub", "alpha_vantage"}
                    and provider_name not in normalized
                ):
                    normalized.append(provider_name)
            if normalized:
                return normalized

        # Live mode fallback:
        # 1) CN symbols with valid tushare mapping keep tushare first
        # 2) Other markets default to yahoo first to avoid long fallback chains
        order: list[str] = []
        if self._supports_tushare_quote(symbol, market):
            order.append("tushare")
        order.extend(["yahoo", "finnhub", "alpha_vantage"])
        deduped: list[str] = []
        for provider_name in order:
            if provider_name not in deduped:
                deduped.append(provider_name)
        return deduped

    def _symbol_map(self, symbol: str) -> dict[str, Any]:
        return self.settings.live_symbol_map.get(symbol.upper(), {})

    async def _get_tushare_quote(
        self,
        symbol: str,
        *,
        market: str | None,
        display_name: str | None,
        currency: str | None,
    ) -> dict[str, Any]:
        ts_code = self._symbol_map(symbol).get("tushare")
        if not ts_code:
            raise ExternalAPIError(f"No Tushare symbol mapping found for '{symbol}'.")
        cache_key = f"quote:{ts_code}:{market or 'CN'}:{display_name or symbol}:{currency or 'CNY'}"

        async def fetch_quote() -> dict[str, Any]:
            rows = await self._tushare_query(
                "rt_idx_k",
                params={"ts_code": ts_code, "freq": "D"},
                fields="ts_code,name,trade_time,open,close,high,low,pre_close,change,pct_change,vol,amount",
            )
            if not rows:
                raise ExternalAPIError(
                    f"Tushare returned no realtime index quote for '{symbol}'."
                )
            item = rows[0]
            return {
                "symbol": symbol,
                "display_name": display_name or item.get("name") or symbol,
                "market": market or "CN",
                "currency": currency or "CNY",
                "price": float(item.get("close") or 0),
                "change": float(item.get("change") or 0),
                "change_percent": float(item.get("pct_change") or 0),
                "open": float(item.get("open") or 0),
                "high": float(item.get("high") or 0),
                "low": float(item.get("low") or 0),
                "previous_close": float(item.get("pre_close") or 0),
                "volume": float(item.get("vol") or 0),
                "amount": float(item.get("amount") or 0),
                "timestamp": self._normalize_tushare_timestamp(item.get("trade_time")),
                "source": "tushare",
                "provider_symbol": ts_code,
            }

        return await self._get_cached_payload(
            namespace="tushare_quote",
            key=cache_key,
            ttl_seconds=55 * 60,
            fetcher=fetch_quote,
        )

    async def _get_tushare_sector_boards(self) -> list[dict[str, Any]]:
        async def fetch_boards() -> list[dict[str, Any]]:
            trade_date, rows = await self._latest_tushare_rows(
                "sw_daily",
                params_factory=lambda trade_date: {"trade_date": trade_date},
                fields="trade_date,ts_code,name,close,change,pct_change,vol,amount",
            )
            sectors = sorted(
                [
                    {
                        "name": row.get("name") or row.get("ts_code"),
                        "change_percent": float(row.get("pct_change") or 0),
                        "turnover_bn": round(float(row.get("amount") or 0) / 100000, 2),
                        "trend": self._classify_sector_trend(float(row.get("pct_change") or 0)),
                        "leaders": [row.get("ts_code") or ""],
                    }
                    for row in rows
                ],
                key=lambda item: abs(item["change_percent"]),
                reverse=True,
            )[:12]
            return [
                {
                    "market": "CN",
                    "market_name": "China",
                    "as_of": self._trade_date_to_iso(trade_date),
                    "source": "tushare",
                    "sectors": sectors,
                }
            ]

        return await self._get_cached_payload(
            namespace="tushare_sector_boards",
            key="cn",
            ttl_seconds=10 * 60,
            fetcher=fetch_boards,
        )

    async def _get_proxy_sector_boards(self) -> list[dict[str, Any]]:
        async def fetch_boards() -> list[dict[str, Any]]:
            boards: list[dict[str, Any]] = []
            for market, definition in self.settings.proxy_sector_boards.items():
                groups = definition.get("groups") or []
                sectors: list[dict[str, Any]] = []
                timestamps: list[str] = []
                for group in groups:
                    member_tasks = [
                        self._get_yahoo_quote(
                            member["symbol"],
                            market=market,
                            display_name=member["label"],
                            currency=None,
                        )
                        for member in group.get("members", [])
                    ]
                    member_quotes = await asyncio.gather(*member_tasks, return_exceptions=True)
                    valid_quotes = [
                        item
                        for item in member_quotes
                        if isinstance(item, dict)
                        and isinstance(item.get("change_percent"), (int, float))
                    ]
                    if not valid_quotes:
                        continue
                    avg_change = round(
                        sum(float(item.get("change_percent") or 0) for item in valid_quotes)
                        / len(valid_quotes),
                        2,
                    )
                    turnover = sum(
                        float(item.get("price") or 0) * float(item.get("volume") or 0)
                        for item in valid_quotes
                        if item.get("price") is not None and item.get("volume") is not None
                    )
                    leaders = sorted(
                        valid_quotes,
                        key=lambda item: float(item.get("change_percent") or 0),
                        reverse=True,
                    )[:2]
                    timestamps.extend(
                        str(item["timestamp"])
                        for item in valid_quotes
                        if item.get("timestamp")
                    )
                    sectors.append(
                        {
                            "name": group["name"],
                            "change_percent": avg_change,
                            "turnover_bn": round(turnover / 1_000_000_000, 2),
                            "trend": self._classify_sector_trend(avg_change),
                            "leaders": [
                                str(item.get("display_name") or item.get("symbol") or "")
                                for item in leaders
                            ],
                        }
                    )
                if sectors:
                    boards.append(
                        {
                            "market": market,
                            "market_name": definition["market_name"],
                            "as_of": max(timestamps) if timestamps else datetime.now(UTC).replace(microsecond=0).isoformat(),
                            "source": "yahoo",
                            "sectors": sectors,
                        }
                    )
            return boards

        return await self._get_cached_payload(
            namespace="proxy_sector_boards",
            key="apac",
            ttl_seconds=5 * 60,
            fetcher=fetch_boards,
        )

    async def _get_live_trend_signals(
        self,
        *,
        sector_snapshot: dict[str, Any] | None = None,
        market_snapshot: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        boards = (
            (sector_snapshot or {}).get("boards")
            if isinstance(sector_snapshot, dict)
            else None
        ) or []
        if not boards:
            raise ExternalAPIError("No sector boards available for live trend signals.")

        quotes = (
            (market_snapshot or {}).get("quotes")
            if isinstance(market_snapshot, dict)
            else None
        ) or []
        quote_by_market = {
            str(item.get("market") or "").upper(): item
            for item in quotes
            if item.get("market")
        }

        cn_amount_ratio: float | None = None
        if any(str(board.get("market") or "").upper() == "CN" for board in boards):
            try:
                cn_amount_ratio = await self._get_tushare_amount_ratio()
            except Exception:
                cn_amount_ratio = None

        signals: list[dict[str, Any]] = []
        for board in boards:
            sectors = board.get("sectors") or []
            if not sectors:
                continue
            market = str(board.get("market") or "").upper()
            market_name = str(board.get("market_name") or market)
            quote = quote_by_market.get(market) or {}
            market_change = float(quote.get("change_percent") or 0)
            positive = [item for item in sectors if float(item.get("change_percent") or 0) > 0]
            avg_change = sum(float(item.get("change_percent") or 0) for item in sectors) / len(sectors)
            blended_change = avg_change if not quote else (avg_change * 0.65 + market_change * 0.35)
            breadth = round(len(positive) / len(sectors) * 100)
            momentum = max(0, min(100, round(50 + blended_change * 10 + (breadth - 50) * 0.35)))
            ranked = sorted(
                sectors,
                key=lambda item: float(item.get("change_percent") or 0),
                reverse=True,
            )
            leadership = " / ".join(item["name"] for item in ranked[:2]) if ranked else "n/a"
            pressure = " / ".join(item["name"] for item in ranked[-2:]) if ranked else "n/a"
            headline = (
                f"{quote.get('display_name')} {market_change:+.2f}%"
                if quote.get("display_name")
                else f"{market_name} sectors avg {avg_change:+.2f}%"
            )
            signals.append(
                {
                    "market": market,
                    "market_name": market_name,
                    "direction": self._classify_market_direction(blended_change, breadth),
                    "regime": self._classify_market_regime(breadth, blended_change),
                    "breadth": breadth,
                    "momentum": momentum,
                    "volume_ratio": cn_amount_ratio if market == "CN" else None,
                    "leadership": leadership,
                    "pressure": pressure,
                    "narrative": f"{headline}; leaders {leadership}; pressure {pressure}.",
                    "as_of": board.get("as_of"),
                    "source": board.get("source") or self.settings.provider,
                }
            )
        if not signals:
            raise ExternalAPIError("No live trend signals could be inferred from sector boards.")
        return signals

    async def _get_tushare_trend_signals(
        self, *, sector_snapshot: dict[str, Any] | None = None
    ) -> list[dict[str, Any]]:
        async def fetch_trends() -> list[dict[str, Any]]:
            boards = (
                (sector_snapshot or {}).get("boards")
                if isinstance(sector_snapshot, dict)
                else None
            ) or await self._get_tushare_sector_boards()
            if not boards:
                raise ExternalAPIError("No Tushare sector boards available for trend signals.")
            sector_board = boards[0]
            sectors = sector_board.get("sectors", [])
            positive = [item for item in sectors if float(item.get("change_percent") or 0) > 0]
            avg_change = (
                sum(float(item.get("change_percent") or 0) for item in sectors) / len(sectors)
                if sectors
                else 0
            )
            breadth = round(len(positive) / len(sectors) * 100) if sectors else 0
            momentum = max(0, min(100, round(50 + avg_change * 18)))
            try:
                amount_ratio = await self._get_tushare_amount_ratio()
            except Exception:
                amount_ratio = None
            direction = self._classify_market_direction(avg_change, breadth)
            regime = self._classify_market_regime(breadth, avg_change)
            leaders = ", ".join(item["name"] for item in sectors[:2]) if sectors else "n/a"
            pressure = ", ".join(item["name"] for item in sectors[-2:]) if sectors else "n/a"
            narrative = (
                f"China breadth {breadth}% with strongest moves in {leaders}; "
                f"pressure concentrated in {pressure}."
            )
            return [
                {
                    "market": "CN",
                    "market_name": "China",
                    "direction": direction,
                    "regime": regime,
                    "breadth": breadth,
                    "momentum": momentum,
                    "volume_ratio": amount_ratio,
                    "leadership": leaders,
                    "pressure": pressure,
                    "narrative": narrative,
                    "as_of": sector_board.get("as_of"),
                    "source": "tushare",
                }
            ]

        return await self._get_cached_payload(
            namespace="tushare_trend_signals",
            key="cn",
            ttl_seconds=10 * 60,
            fetcher=fetch_trends,
        )

    async def _latest_tushare_rows(
        self,
        api_name: str,
        *,
        params_factory,
        fields: str,
        lookback_days: int = 7,
    ) -> tuple[str, list[dict[str, Any]]]:
        today = self._shanghai_now().date()
        for offset in range(lookback_days):
            trade_date = (today - timedelta(days=offset)).strftime("%Y%m%d")
            rows = await self._tushare_query(
                api_name,
                params=params_factory(trade_date),
                fields=fields,
            )
            if rows:
                return trade_date, rows
        raise ExternalAPIError(f"Tushare {api_name} returned no rows in the last {lookback_days} days.")

    async def _get_tushare_amount_ratio(self) -> float | None:
        async def fetch_ratio() -> dict[str, Any]:
            amount_values: list[float] = []
            today = self._shanghai_now().date()
            for offset in range(10):
                trade_date = (today - timedelta(days=offset)).strftime("%Y%m%d")
                rows = await self._tushare_query(
                    "daily_info",
                    params={"trade_date": trade_date, "exchange": "SH"},
                    fields="trade_date,exchange,amount",
                )
                row = next((item for item in rows if item.get("exchange") == "SH"), None)
                if row and row.get("amount"):
                    amount_values.append(float(row["amount"]))
                if len(amount_values) >= 2:
                    break
            if len(amount_values) < 2 or amount_values[1] == 0:
                return {"value": None}
            return {"value": round(amount_values[0] / amount_values[1], 2)}

        payload = await self._get_cached_payload(
            namespace="tushare_amount_ratio",
            key="sh",
            ttl_seconds=10 * 60,
            fetcher=fetch_ratio,
        )
        return payload.get("value")

    def _classify_sector_trend(self, pct_change: float) -> str:
        if pct_change >= 1.0:
            return "strong"
        if pct_change >= 0:
            return "steady"
        if pct_change <= -1.0:
            return "weak"
        return "soft"

    def _classify_market_direction(self, pct_change: float, breadth: int) -> str:
        if pct_change >= 0.8 and breadth >= 60:
            return "uptrend"
        if pct_change >= 0.2 and breadth >= 52:
            return "rebound"
        if pct_change <= -0.6 and breadth <= 40:
            return "downtrend"
        return "sideways"

    def _classify_market_regime(self, breadth: int, avg_change: float) -> str:
        if breadth >= 65 and avg_change > 0.5:
            return "risk-on"
        if breadth <= 40 and avg_change < 0:
            return "defensive"
        if breadth >= 50:
            return "selective"
        return "mixed"

    def _trade_date_to_iso(self, trade_date: str | None) -> str | None:
        if not trade_date:
            return None
        try:
            return datetime.strptime(trade_date, "%Y%m%d").replace(tzinfo=UTC).isoformat()
        except ValueError:
            return trade_date

    def _normalize_tushare_timestamp(self, value: str | None) -> str | None:
        if not value:
            return None
        for fmt in ("%Y%m%d %H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y%m%d", "%Y-%m-%d"):
            try:
                return datetime.strptime(value, fmt).replace(tzinfo=UTC).isoformat()
            except ValueError:
                continue
        return value

    def _coerce_float(self, *values: Any) -> float | None:
        for value in values:
            if value in (None, ""):
                continue
            try:
                number = float(value)
            except (TypeError, ValueError):
                continue
            if number == 0 and value not in (0, 0.0, "0", "0.0"):
                continue
            return number
        return None

    def _last_numeric(self, values: Any) -> float | None:
        if not isinstance(values, list):
            return None
        for value in reversed(values):
            if value in (None, ""):
                continue
            try:
                return float(value)
            except (TypeError, ValueError):
                continue
        return None

    def _shanghai_now(self) -> datetime:
        return datetime.now(SHANGHAI_TZ)

    def _build_support_matrix(
        self,
        snapshot: dict[str, Any],
        sectors: dict[str, Any],
        trends: dict[str, Any],
    ) -> dict[str, Any]:
        return {
            "quotes": {
                "coverage": snapshot.get("coverage", "unknown"),
                "supported_quotes": len(snapshot.get("quotes") or []),
                "failed_quotes": len(snapshot.get("errors") or []),
            },
            "sectors": {
                "coverage": sectors.get("coverage", "unknown"),
                "boards": sectors.get("board_count", 0),
                "unsupported_markets": sectors.get("unsupported_markets", []),
            },
            "trends": {
                "coverage": trends.get("coverage", "unknown"),
                "signals": len(trends.get("signals") or []),
                "unsupported_markets": trends.get("unsupported_markets", []),
            },
        }

    def _build_live_trend_placeholders(self) -> list[dict[str, Any]]:
        return [
            {
                "market": "APAC",
                "market_name": "APAC aggregate",
                "direction": "unknown",
                "regime": "provider-required",
                "breadth": None,
                "momentum": None,
                "volume_ratio": None,
                "leadership": "requires sector-capable provider",
                "pressure": "requires sector-capable provider",
                "narrative": "Live trend inference needs sector breadth and turnover feeds.",
                "as_of": datetime.now(UTC).replace(microsecond=0).isoformat(),
                "source": self.settings.provider,
            }
        ]

    def _expected_live_markets(self) -> set[str]:
        markets = {
            str(market or "").upper()
            for market in self.settings.proxy_sector_boards.keys()
            if market
        }
        if self.settings.tushare_token:
            markets.add("CN")
        return markets

    def _live_source_label(self, markets: set[str]) -> str:
        normalized = {str(item or "").upper() for item in markets if item}
        if normalized == {"CN"}:
            return "tushare"
        if normalized and "CN" in normalized:
            return "mixed"
        if normalized:
            return "yahoo"
        return self.settings.provider

    async def _get_cached_payload(
        self,
        *,
        namespace: str,
        key: str,
        ttl_seconds: int,
        fetcher,
    ) -> dict[str, Any] | list[dict[str, Any]]:
        cache_entry = self._load_cache(namespace=namespace, key=key)
        if cache_entry and cache_entry["age_seconds"] is not None and cache_entry["age_seconds"] <= ttl_seconds:
            return self._attach_cache_meta(
                cache_entry["data"],
                status="hit",
                cached_at=cache_entry["cached_at"],
                age_seconds=cache_entry["age_seconds"],
            )
        try:
            payload = await fetcher()
        except Exception:
            if cache_entry:
                return self._attach_cache_meta(
                    cache_entry["data"],
                    status="stale_fallback",
                    cached_at=cache_entry["cached_at"],
                    age_seconds=cache_entry["age_seconds"],
                )
            raise
        self._write_cache(namespace=namespace, key=key, data=payload)
        return self._attach_cache_meta(payload, status="refresh", cached_at=None, age_seconds=0)

    def _cache_path(self, *, namespace: str, key: str) -> Path:
        digest = hashlib.sha1(key.encode("utf-8"), usedforsecurity=False).hexdigest()
        return CACHE_DIR / f"{namespace}-{digest}.json"

    def _load_cache(self, *, namespace: str, key: str) -> dict[str, Any] | None:
        path = self._cache_path(namespace=namespace, key=key)
        if not path.exists():
            return None
        try:
            payload = json.loads(path.read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        cached_at = payload.get("cached_at")
        data = payload.get("data")
        if cached_at is None or data is None:
            return None
        age_seconds = self._cache_age_seconds(cached_at)
        return {"cached_at": cached_at, "age_seconds": age_seconds, "data": data}

    def _write_cache(self, *, namespace: str, key: str, data: Any) -> None:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        path = self._cache_path(namespace=namespace, key=key)
        payload = {
            "cached_at": datetime.now(UTC).replace(microsecond=0).isoformat(),
            "data": data,
        }
        path.write_text(json.dumps(payload, ensure_ascii=False), "utf-8")

    def _cache_age_seconds(self, cached_at: str) -> int | None:
        try:
            parsed = datetime.fromisoformat(cached_at.replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=UTC)
        return max(0, int((datetime.now(UTC) - parsed.astimezone(UTC)).total_seconds()))

    def _attach_cache_meta(
        self,
        payload: dict[str, Any] | list[dict[str, Any]],
        *,
        status: str,
        cached_at: str | None,
        age_seconds: int | None,
    ) -> dict[str, Any] | list[dict[str, Any]]:
        if not isinstance(payload, dict):
            return payload
        enriched = dict(payload)
        cache = dict(enriched.get("cache") or {})
        cache["status"] = status
        if cached_at is not None:
            cache["cached_at"] = cached_at
        if age_seconds is not None:
            cache["age_seconds"] = age_seconds
        enriched["cache"] = cache
        return enriched
