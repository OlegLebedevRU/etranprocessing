import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services import file_change_publisher as publisher


def test_rolled_back_and_nested_file_changes_do_not_publish(monkeypatch):
    monkeypatch.setattr(publisher, "_pending", set())
    s = SimpleNamespace(
        info={publisher._KEY: {(1, 2)}}, in_nested_transaction=lambda: True
    )
    publisher.committed(s)
    assert not publisher._pending
    publisher.discard(s)
    s.in_nested_transaction = lambda: False
    publisher.committed(s)
    assert not publisher._pending
    s.info[publisher._KEY] = {(3, 4)}
    publisher.committed(s)
    assert publisher._pending == {(3, 4)}


@pytest.mark.anyio
@pytest.mark.parametrize("anyio_backend", ["asyncio"])
@pytest.mark.parametrize("failure", ["connection", "channel", "publish"])
async def test_reconnect_and_flush_unconfirmed_file_changes(monkeypatch, failure):
    monkeypatch.setattr(publisher, "_pending", set())
    monkeypatch.setattr(publisher, "_wake", asyncio.Event())
    monkeypatch.setattr(publisher, "_RETRY_SECONDS", 0)
    opened = [asyncio.Event(), asyncio.Event()]
    delivered = asyncio.Event()
    bodies = []

    async def publish(message, **kwargs):
        bodies.append(json.loads(message.body))
        if len(bodies) == 2:
            delivered.set()

    def connection(index):
        conn = MagicMock()
        conn.__aenter__.return_value = conn
        conn.close_callbacks = set()
        channel = MagicMock()
        channel.close_callbacks = set()
        conn.channel = AsyncMock(return_value=channel)
        exchange = MagicMock()
        exchange.publish = AsyncMock(side_effect=OSError() if index == 0 else publish)

        async def get_exchange(*args, **kwargs):
            opened[index].set()
            return exchange

        channel.get_exchange = get_exchange
        return conn

    first, second = connection(0), connection(1)
    connect = AsyncMock(side_effect=[first, second])
    monkeypatch.setattr(publisher.aio_pika, "connect", connect)
    task = asyncio.create_task(publisher.run("amqp://localhost"))
    try:
        async with asyncio.timeout(4):
            await opened[0].wait()
            if failure != "publish":
                target = (
                    first if failure == "connection" else first.channel.return_value
                )
                for callback in target.close_callbacks:
                    callback(target, OSError())
                await opened[1].wait()  # No file event needed to reconnect.
            publisher._pending.update({(3, 4), (5, 6)})
            publisher._wake.set()
            await delivered.wait()
        assert connect.await_count == 2
        assert sorted((b["org"], b["terminal"]) for b in bodies) == [(3, 4), (5, 6)]
        assert all(b["kinds"] == ["files"] for b in bodies)
        assert not publisher._pending
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    second.__aexit__.assert_awaited_once()
