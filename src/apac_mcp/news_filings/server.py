"""MCP server for news and filings."""

from __future__ import annotations

from mcp.server.fastmcp import FastMCP

from apac_mcp.news_filings.service import NewsFilingsService
from apac_mcp.shared.config import get_settings


settings = get_settings()
service = NewsFilingsService(settings)
mcp = FastMCP(
    "news-filings-mcp",
    instructions="APAC news and filings tools for headlines, company news, and feed ingestion.",
    json_response=True,
)


@mcp.tool()
async def get_headlines(
    region: str = "apac",
    limit: int = 10,
    query: str | None = None,
    source_mode: str = "hybrid",
) -> dict:
    """Get APAC market headlines. source_mode: hybrid/api/browser."""
    return await service.get_headlines(
        region=region, limit=limit, query=query, source_mode=source_mode
    )


@mcp.tool()
async def get_company_news(
    symbol: str,
    from_date: str | None = None,
    to_date: str | None = None,
    limit: int = 10,
    source_mode: str = "hybrid",
) -> dict:
    """Get company-specific news. source_mode: hybrid/api/browser."""
    return await service.get_company_news(
        symbol,
        from_date=from_date,
        to_date=to_date,
        limit=limit,
        source_mode=source_mode,
    )


@mcp.tool()
async def get_filings(exchange: str, limit: int = 10) -> dict:
    """Get exchange filings from configured feeds."""
    return await service.get_filings(exchange, limit=limit)


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
