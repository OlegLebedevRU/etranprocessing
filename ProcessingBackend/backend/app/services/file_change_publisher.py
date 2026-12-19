"""Publish file-state invalidation only after the owning transaction commits."""

import asyncio
import json
import logging
import os

import aio_pika
from aio_pika.abc import AbstractConnection
from etranprocessing_db.file_manager import (
    FileManagerOperation,
    FileManagerReadinessProbe,
)
from sqlalchemy import event
from sqlalchemy.orm import Session

log = logging.getLogger(__name__)
_pending: set[tuple[int, int]] = set()
_wake = asyncio.Event()
_KEY = "portal_file_changes"
_RETRY_SECONDS = 5
_CAPACITY = 512


@event.listens_for(Session, "before_flush")
def collect(session, _context, _instances):
    for obj in (*session.new, *session.dirty):
        if isinstance(obj, (FileManagerOperation, FileManagerReadinessProbe)):
            session.info.setdefault(_KEY, set()).add((obj.tenant_id, obj.terminal_id))


@event.listens_for(Session, "after_rollback")
def discard(session):
    session.info.pop(_KEY, None)


@event.listens_for(Session, "after_commit")
def committed(session):
    if session.in_nested_transaction():
        return
    items = session.info.pop(_KEY, ())
    if items:
        for item in items:
            if len(_pending) < _CAPACITY:
                _pending.add(item)
        _wake.set()


async def _publish(connection: AbstractConnection) -> None:
    disconnected = False

    def on_close(*_: object) -> None:
        # A publisher can be idle for hours. Don't wait for the next file
        # change to discover that the broker has gone away.
        nonlocal disconnected
        disconnected = True
        _wake.set()

    connection.close_callbacks.add(on_close)
    channel = await connection.channel()
    channel.close_callbacks.add(on_close)
    exchange = await channel.get_exchange("portal.changes.v1", ensure=False)
    while not disconnected:
        if not _pending:
            await _wake.wait()
        _wake.clear()
        if disconnected:
            return
        await asyncio.sleep(0.15)
        for key in tuple(_pending):
            if disconnected:
                return
            org, terminal = key
            body = json.dumps(
                {"v": 1, "org": org, "terminal": terminal, "kinds": ["files"]}
            ).encode()
            # Remove before awaiting so a concurrent commit for the same
            # terminal remains pending. Retry unconfirmed hints on reconnect.
            _pending.remove(key)
            try:
                await exchange.publish(
                    aio_pika.Message(body=body),
                    routing_key="",
                    mandatory=False,
                    timeout=2,
                )
            except (
                OSError,
                TimeoutError,
                aio_pika.exceptions.AMQPException,
                RuntimeError,
            ):
                if len(_pending) < _CAPACITY:
                    _pending.add(key)
                raise


async def run(url: str):
    while True:
        try:
            async with await aio_pika.connect(url, timeout=5) as connection:
                await _publish(connection)
        except OSError, TimeoutError, aio_pika.exceptions.AMQPException, RuntimeError:
            log.warning("File notification channel unavailable; retrying")
        await asyncio.sleep(_RETRY_SECONDS)


def start():
    url = os.environ.get("PORTAL_AMQP_URL")
    return asyncio.create_task(run(url)) if url else None
