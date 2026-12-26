import asyncio
import logging

import asyncpg
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from app.database import DatabaseUnavailable, engine

router = APIRouter()
logger = logging.getLogger(__name__)


@router.get("/health")
async def health():
    return {"status": "ok"}


@router.get("/ready")
async def ready():
    """Check the same pool used by terminal requests without changing liveness."""
    headers = {"Cache-Control": "no-store"}
    try:
        async with asyncio.timeout(3), engine.connect() as connection:
            await connection.execute(text("SELECT 1"))
    except (
        DatabaseUnavailable,
        SQLAlchemyError,
        OSError,
        asyncpg.PostgresError,
    ) as exc:
        logger.warning("database_readiness_failed error=%s", type(exc).__name__)
        return JSONResponse({"status": "unavailable"}, status_code=503, headers=headers)
    return JSONResponse({"status": "ok"}, headers=headers)


@router.get("/debug/headers")
async def debug_headers(request: Request):
    headers = dict(request.headers)
    logger.info(f"Debug headers: {headers}")
    return headers
