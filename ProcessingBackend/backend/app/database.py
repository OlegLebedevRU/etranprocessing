import asyncio
import logging
import random
from collections.abc import AsyncIterator
from time import monotonic

import asyncpg
from etranprocessing_db.base import Base
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import AsyncAdaptedQueuePool, PoolProxiedConnection

from app.config import settings

logger = logging.getLogger("uvicorn.error.database")
_DSN = (
    make_url(settings.database_url)
    .set(drivername="postgresql")
    .render_as_string(hide_password=False)
)
_ATTEMPTS = 3


class DatabaseUnavailable(Exception):
    """A temporary failure. The outcome of a commit may be unknown."""


def temporary_failure(exc: BaseException) -> bool:
    if isinstance(exc, DBAPIError):
        state = getattr(exc.orig, "sqlstate", "") or ""
        return (
            exc.connection_invalidated
            or state.startswith("08")
            or state
            in {
                "53300",
                "57P01",
                "57P02",
                "57P03",
                "57014",
                "55P03",
            }
        )
    return isinstance(
        exc,
        (
            PoolTimeout,
            TimeoutError,
            ConnectionError,
            asyncpg.PostgresConnectionError,
            asyncpg.CannotConnectNowError,
            asyncpg.TooManyConnectionsError,
        ),
    )


async def _connect() -> asyncpg.Connection:
    # Retry only physical connection establishment, never SQL or transaction exit.
    for attempt in range(1, _ATTEMPTS + 1):
        try:
            return await asyncpg.connect(
                dsn=_DSN,
                timeout=settings.db_connect_timeout_seconds,
                command_timeout=settings.db_command_timeout_seconds,
            )
        except (
            OSError,
            asyncpg.PostgresConnectionError,
            asyncpg.CannotConnectNowError,
            asyncpg.TooManyConnectionsError,
        ) as exc:
            logger.warning(
                "db_connect_failed attempt=%d error=%s", attempt, type(exc).__name__
            )
            if attempt == _ATTEMPTS:
                raise DatabaseUnavailable from exc
            await asyncio.sleep(random.uniform(0, 0.1 * 2 ** (attempt - 1)))
    raise AssertionError("unreachable")


class TimedPool(AsyncAdaptedQueuePool):
    """Measure each checkout, keeping session acquisition lazy for auth failures."""

    def connect(self) -> PoolProxiedConnection:
        started = monotonic()
        try:
            return super().connect()
        finally:
            elapsed = (monotonic() - started) * 1000
            if elapsed >= 250:
                logger.warning(
                    "db_slow_checkout acquire_ms=%.1f %s", elapsed, self.status()
                )


engine = create_async_engine(
    settings.database_url,
    echo=False,
    pool_pre_ping=True,
    pool_recycle=300,
    pool_size=5,
    poolclass=TimedPool,
    max_overflow=10,
    pool_timeout=settings.db_pool_timeout_seconds,
    async_creator=_connect,
)
async_session = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


async def get_db() -> AsyncIterator[AsyncSession]:
    started = monotonic()
    try:
        async with async_session() as session:
            yield session
    except (
        DatabaseUnavailable,
        PoolTimeout,
        DBAPIError,
        TimeoutError,
        ConnectionError,
        asyncpg.PostgresError,
    ) as exc:
        if not isinstance(exc, DatabaseUnavailable) and not temporary_failure(exc):
            raise
        logger.warning(
            "db_unavailable elapsed_ms=%.1f error=%s %s",
            (monotonic() - started) * 1000,
            type(exc).__name__,
            engine.pool.status(),
        )
        raise DatabaseUnavailable from exc


__all__ = [
    "Base",
    "DatabaseUnavailable",
    "async_session",
    "engine",
    "get_db",
    "temporary_failure",
]
