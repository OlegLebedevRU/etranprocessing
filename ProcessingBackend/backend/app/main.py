import asyncio
import logging
from contextlib import asynccontextmanager
from xml.sax.saxutils import escape

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response

from app.config import settings
from app.database import DatabaseUnavailable, engine
from app.file_manager_database import engine as fm_engine

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    if settings.ca_signer_backend == "local":
        from app.services.local_ca import issuing_key

        await asyncio.to_thread(issuing_key)
        logger.info("Terminal issuing CA loaded; local signer ready")
    from app.services.file_change_publisher import start

    publisher = start()
    try:
        yield
    finally:
        if publisher:
            publisher.cancel()
            await asyncio.gather(publisher, return_exceptions=True)
        await fm_engine.dispose()
        await engine.dispose()


app = FastAPI(
    title="Processing Backend",
    description="etranprocessing API for terminals",
    version="0.1.0",
    lifespan=lifespan,
)


def _xml_error_response(status_code: int, detail: str) -> Response:
    """Return an XML error response for the licensebilling API.

    The legacy terminal client expects XML; FastAPI defaults to JSON.
    For recognized terminals, we return 200 with Result=ERROR (infrastructure error).
    For unrecognized terminals (401), we return 401 with Result=ERROR.
    """
    content = (
        "<?xml version='1.0' encoding='UTF-8'?>\n"
        "<Response>"
        "<Result>ERROR</Result>"
        f"<Description>{detail}</Description>"
        "</Response>"
    )
    return Response(
        content=content,
        status_code=status_code if status_code == 401 else 200,
        media_type="application/xml",
    )


@app.exception_handler(DatabaseUnavailable)
async def database_unavailable(request: Request, exc: DatabaseUnavailable):
    headers = {"Retry-After": "5", "Cache-Control": "no-store"}
    path = request.url.path
    if path.startswith(("/api/licensebilling", "/licensebilling")):
        # Preserve the terminal's existing HTTP 200 / XML infrastructure error.
        response = _xml_error_response(503, "Service temporarily unavailable")
        response.headers.update(headers)
        return response
    if path.startswith(("/api/payment", "/api/gategauge", "/api/techgate")):
        ext_id = escape(getattr(request.state, "payment_ext_id", "")[:20])
        ref = f"<PaymExtId>{ext_id}</PaymExtId>" if ext_id else ""
        return Response(
            '<?xml version="1.0" encoding="UTF-8"?>'
            f"<Response><Result>ERROR</Result>{ref}"
            "<Description>Service temporarily unavailable</Description></Response>",
            status_code=503,
            headers=headers,
            media_type="application/xml",
        )
    return JSONResponse(
        {"detail": "database_unavailable"}, status_code=503, headers=headers
    )


@app.exception_handler(HTTPException)
async def xml_licensebilling_exception_handler(request: Request, exc: HTTPException):
    """Return XML responses for errors on /api/licensebilling and /licensebilling routes."""
    if request.url.path.startswith(
        "/api/licensebilling"
    ) or request.url.path.startswith("/licensebilling"):
        logger.warning(
            "XML error for %s %s: %d %s",
            request.method,
            request.url.path,
            exc.status_code,
            exc.detail,
        )
        return _xml_error_response(exc.status_code, str(exc.detail))
    # For all other routes, use default JSON behavior
    from fastapi.exception_handlers import http_exception_handler

    return await http_exception_handler(request, exc)


app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

from app.routers import (
    camera_credential_recipient,
    certificates,
    devices_legacy,
    file_manager,
    gate_gauge,
    health,
    leo4proxy,
    licensebilling,
    list_menu,
    payment,
    tech_gate,
)

app.include_router(health.router, prefix="/api", tags=["health"])
app.include_router(camera_credential_recipient.router)
app.include_router(file_manager.agent_router)
app.include_router(file_manager.internal_router)
from app.routers.file_manager_probe import router as fm_probe_router

app.include_router(fm_probe_router)
app.include_router(leo4proxy.router, prefix="/api/leo4proxy", tags=["leo4proxy"])
app.include_router(
    licensebilling.router, prefix="/api/licensebilling", tags=["licensebilling"]
)
app.include_router(
    licensebilling.router,
    prefix="/licensebilling",
    tags=["licensebilling"],
    include_in_schema=False,
)
app.include_router(gate_gauge.router, prefix="/api/gategauge", tags=["gategauge"])
app.include_router(tech_gate.router, prefix="/api/techgate", tags=["techgate"])
app.include_router(payment.router, prefix="/api/payment", tags=["payment"])
app.include_router(
    certificates.router, prefix="/api/certificates", tags=["certificates"]
)
app.include_router(list_menu.router, prefix="/api", tags=["menu"])
app.include_router(devices_legacy.router, tags=["devices_legacy"])
