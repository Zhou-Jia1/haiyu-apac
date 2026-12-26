"""MCP server for market data."""

from __future__ import annotations

from mcp.server.fastmcp import FastMCP

from apac_mcp.market_data.service import MarketDataService
from apac_mcp.shared.config import get_settings


settings = get_settings()
service = MarketDataService(settings)
mcp = FastMCP(
    "market-data-mcp",
    instructions="APAC market data tools for quotes, market snapshots, and FX.",
    json_response=True,
)


@mcp.tool()
async def get_quote(
    symbol: str,
    market: str | None = None,
    display_name: str | None = None,
    currency: str | None = None,
) -> dict:
    """Get a quote for one ticker or index symbol."""
    return await service.get_quote(
        symbol,
        market=market,
        display_name=display_name,
        currency=currency,
    )


@mcp.tool()
async def get_market_snapshot(
    region: str = "apac",
    instruments: list[dict] | None = None,
) -> dict:
    """Get a batch market snapshot for APAC instruments."""
    return await service.get_market_snapshot(region=region, instruments=instruments)


@mcp.tool()
async def get_sector_snapshot(region: str = "apac") -> dict:
    """Get APAC sector boards grouped by market."""
    return await service.get_sector_snapshot(region=region)


@mcp.tool()
async def get_trend_snapshot(region: str = "apac") -> dict:
    """Get APAC market trend and breadth signals."""
    return await service.get_trend_snapshot(region=region)


@mcp.tool()
async def get_market_overview(
    region: str = "apac",
    instruments: list[dict] | None = None,
) -> dict:
    """Get quotes, sector boards, and trend signals in one payload."""
    return await service.get_market_overview(region=region, instruments=instruments)


@mcp.tool()
async def get_fx(from_currency: str, to_currency: str) -> dict:
    """Get an FX rate."""
    return await service.get_fx(from_currency, to_currency)


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
