"""HTTP helpers."""

from __future__ import annotations

from typing import Any

import httpx


class ExternalAPIError(RuntimeError):
    """Raised when an upstream API returns an error."""


async def fetch_json(
    client: httpx.AsyncClient,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> Any:
    response = await client.get(url, params=params, headers=headers)
    response.raise_for_status()
    return response.json()


async def fetch_text(
    client: httpx.AsyncClient,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> str:
    response = await client.get(url, params=params, headers=headers)
    response.raise_for_status()
    return response.text
