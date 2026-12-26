"""MCP server for monitoring MCP and skill health."""

from __future__ import annotations

from typing import Any

from mcp.server.fastmcp import FastMCP

from apac_mcp.ops.service import OpsService
from apac_mcp.shared.config import get_settings


settings = get_settings()
service = OpsService(settings)
mcp = FastMCP(
    "ops-mcp",
    instructions="Operational health tools for MCP servers, datasets, and skill runs.",
    json_response=True,
)


@mcp.tool()
async def get_system_health(
    runtime_state: dict[str, Any] | None = None,
    expected_skills: list[str] | None = None,
) -> dict:
    """Inspect MCP availability, data freshness, and OpenClaw skill health."""
    return await service.get_system_health(
        runtime_state=runtime_state,
        expected_skills=expected_skills,
    )


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
