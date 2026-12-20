import asyncio

import pytest

from app.services.service_http import service_client, service_pool


@pytest.mark.anyio
async def test_two_callers_share_connection_without_sharing_identity():
    connections = []
    requests = []
    closed = asyncio.Event()

    async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        connections.append(writer)
        try:
            while True:
                requests.append(await reader.readuntil(b"\r\n\r\n"))
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nSet-Cookie: id=a; Path=/\r\n\r\n"
                )
                await writer.drain()
        except asyncio.IncompleteReadError:
            writer.close()
            closed.set()

    async with await asyncio.start_server(serve, "127.0.0.1", 0) as server:
        url = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        async with service_pool():
            async with service_client(timeout=2) as first:
                await first.get(url, headers={"X-Caller": "a"})
            async with service_client(timeout=1) as second:
                await second.get(url)
            assert len(connections) == 1
            assert b"cookie:" not in requests[1].lower()
            assert b"x-caller:" not in requests[1].lower()
        await asyncio.wait_for(closed.wait(), 2)
