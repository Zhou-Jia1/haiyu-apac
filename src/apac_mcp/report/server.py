"""MCP server for report generation."""

from __future__ import annotations

from typing import Any

from mcp.server.fastmcp import FastMCP

from apac_mcp.report.service import ReportService


service = ReportService()
mcp = FastMCP(
    "report-mcp",
    instructions="Report tools for APAC close composition, QC, and email rendering.",
    json_response=True,
)


@mcp.tool()
def compose_apac_close_report(
    report_date: str,
    market_snapshot: dict[str, Any],
    headlines: list[dict[str, Any]],
    house_view: str | None = None,
    watchlist: list[str] | None = None,
) -> dict:
    """Compose an APAC close report in structured and markdown form."""
    return service.compose_apac_close_report(
        report_date=report_date,
        market_snapshot=market_snapshot,
        headlines=headlines,
        house_view=house_view,
        watchlist=watchlist,
    )


@mcp.tool()
def render_email_package(title: str, markdown: str) -> dict:
    """Render report markdown into an email package."""
    return service.render_email_package(title, markdown)


@mcp.tool()
def score_report_quality(markdown: str) -> dict:
    """Score report completeness using required sections."""
    return service.score_report_quality(markdown)


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
