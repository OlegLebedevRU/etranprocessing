"""Share sockets within one worker, never caller cookies or auth headers."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx


class _BorrowedTransport(httpx.AsyncBaseTransport):
    # AsyncClient closes this adapter. Only the application closes the pool.
    def __init__(self, pool: httpx.AsyncHTTPTransport):
        self.pool = pool

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        return await self.pool.handle_async_request(request)


_pools: dict[asyncio.AbstractEventLoop, _BorrowedTransport] = {}


@asynccontextmanager
async def service_pool() -> AsyncIterator[None]:
    loop = asyncio.get_running_loop()
    limits = httpx.Limits(
        max_connections=100, max_keepalive_connections=16, keepalive_expiry=4
    )
    async with httpx.AsyncHTTPTransport(limits=limits) as pool:
        if loop in _pools:
            raise RuntimeError("duplicate service pool")
        _pools[loop] = _BorrowedTransport(pool)
        try:
            yield
        finally:
            del _pools[loop]


def service_client(*, timeout: httpx.Timeout | float | None) -> httpx.AsyncClient:
    transport = _pools.get(asyncio.get_running_loop())
    if transport is None:
        return httpx.AsyncClient(timeout=timeout)
    return httpx.AsyncClient(timeout=timeout, transport=transport)
