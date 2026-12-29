import asyncio
import logging
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, Request, status
from fastapi.middleware.cors import CORSMiddleware
from starlette.responses import JSONResponse

from app.config import settings
from app.database import engine
from app.routers import (
    admin_mqtt,
    admin_organizations,
    admin_tenants,
    admin_terminals,
    admin_users,
    archive,
    auth,
    billing,
    catalog,
    dashboard,
    file_manager,
    groups,
    hub,
    integrations,
    iot_consumer,
    mcp_proxy,
    mcp_waitlist,
    menu_variants,
    monitoring,
    profile,
    registration,
    remote_sessions,
    reports,
    services,
    settings_users,
    subscriptions,
    terminal_bindings,
    terminal_inventory,
    video,
    video_control,
)
from app.routers import (
    settings as settings_router,
)
from app.schema_compatibility import verify_schema_compatibility
from app.services.iot_event_consumer import iot_event_consumer
from app.user_store import AuthStoreUnavailable, get_user_store

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)


async def _cleanup_expired_sessions_task() -> None:
    """Background task running every 6 hours to clean up expired/revoked sessions."""
    while True:
        try:
            await asyncio.sleep(6 * 3600)
            store = get_user_store()
            deleted = await store.cleanup_expired_sessions()
            logger.info("Background session cleanup removed %d sessions", deleted)
        except asyncio.CancelledError:
            break
        except Exception as exc:  # noqa: BLE001
            logger.warning("Error in background session cleanup: %s", exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    from app.services.service_http import service_pool

    async with service_pool(), _lifespan(app):
        yield


@asynccontextmanager
async def _lifespan(app: FastAPI):
    # Schema compatibility verification at startup (strictly read-only, zero automatic DDL)
    if settings.database_url and settings.schema_compatibility_check_enabled:
        await verify_schema_compatibility(
            engine,
            expected_revision=settings.required_alembic_revision,
        )

    if settings.yookassa_enabled and (
        not settings.yookassa_shop_id
        or not settings.yookassa_secret_key
        or not settings.yookassa_return_url_base.startswith("https://")
    ):
        raise RuntimeError(
            "Enabled YooKassa requires configured credentials and HTTPS return URL"
        )
    cleanup_task: asyncio.Task | None = None
    consumer_task: asyncio.Task | None = None
    subscription_task: asyncio.Task | None = None
    if settings.session_cleanup_enabled:
        cleanup_task = asyncio.create_task(_cleanup_expired_sessions_task())
    if settings.iot_consumer_enabled:
        consumer_task = asyncio.create_task(iot_event_consumer.run_worker())
    from app.services import portal_changes
    from app.services.subscription_worker import run_worker

    if admin_mqtt.OBS.parent.is_dir():
        admin_mqtt.schedule_recovery()
    change_task = asyncio.create_task(portal_changes.run())
    subscription_task = asyncio.create_task(run_worker())
    try:
        yield
    finally:
        if cleanup_task is not None:
            cleanup_task.cancel()
            with suppress(asyncio.CancelledError):
                await cleanup_task
        if consumer_task is not None:
            consumer_task.cancel()
            with suppress(asyncio.CancelledError):
                await consumer_task
        if admin_mqtt.retry_task is not None:
            admin_mqtt.retry_task.cancel()
            await asyncio.gather(admin_mqtt.retry_task, return_exceptions=True)
        change_task.cancel()
        await asyncio.gather(change_task, return_exceptions=True)
        if subscription_task is not None:
            subscription_task.cancel()
            with suppress(asyncio.CancelledError):
                await subscription_task


app = FastAPI(title="MenuBuilder API", version="0.2.0", lifespan=lifespan)


@app.exception_handler(AuthStoreUnavailable)
async def auth_store_unavailable(_request: Request, exc: AuthStoreUnavailable):
    logging.getLogger(__name__).warning(
        "Auth store unavailable during %s (%s)", exc, type(exc.__cause__).__name__
    )
    return JSONResponse(
        status_code=503,
        content={
            "detail": "Сервис входа временно недоступен. Повторите попытку позже."
        },
        headers={"Retry-After": "30", "Cache-Control": "no-store"},
    )


app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def csrf_protection_middleware(request: Request, call_next):
    # CSRF check: if authenticated via cookie (no Authorization Bearer header)
    # on mutating methods (POST, PUT, PATCH, DELETE), require X-Requested-With: XMLHttpRequest.
    # Exclude login and refresh.
    auth_header = request.headers.get("Authorization")
    has_bearer = bool(auth_header and auth_header.startswith("Bearer "))
    if (
        not has_bearer
        and "accessToken" in request.cookies
        and request.method in ("POST", "PUT", "PATCH", "DELETE")
        and not request.url.path.endswith(
            (
                "/auth/login",
                "/auth/refresh",
                "/auth/register",
                "/auth/register/confirm",
                "/auth/register/resend",
                "/confirm-email",
            )
        )
        and request.headers.get("X-Requested-With") != "XMLHttpRequest"
    ):
        return JSONResponse(
            status_code=status.HTTP_403_FORBIDDEN,
            content={"detail": "CSRF check failed"},
        )
    return await call_next(request)


from app.routers import (
    admin_device_events,
    admin_identity_changes,
    ai_assistant,
    cameras,
    certificate_renewal,
)

app.include_router(admin_identity_changes.router)
app.include_router(ai_assistant.router)

app.include_router(admin_mqtt.router)
app.include_router(admin_device_events.router)

app.include_router(certificate_renewal.router)
app.include_router(cameras.router)
app.include_router(auth.router, prefix="/api", tags=["auth"])
app.include_router(registration.router, prefix="/api", tags=["registration"])
app.include_router(admin_users.router, prefix="/api", tags=["admin-users"])
app.include_router(admin_tenants.router, prefix="/api", tags=["admin-tenants"])
# Browser-facing alias /api/auth/switch-tenant (refreshToken cookie path = /api/auth)
app.include_router(admin_tenants.auth_alias_router, prefix="/api", tags=["auth"])
app.include_router(admin_organizations.router, tags=["admin-organizations"])
app.include_router(admin_terminals.router, tags=["admin-terminals"])
app.include_router(groups.router, prefix="/api/groups", tags=["groups"])
app.include_router(services.router, prefix="/api/services", tags=["services"])
app.include_router(catalog.router)
app.include_router(
    menu_variants.router, prefix="/api/menu-variants", tags=["menu-variants"]
)
app.include_router(terminal_bindings.router, prefix="/api", tags=["terminals"])
app.include_router(billing.router)
app.include_router(profile.router, prefix="/api", tags=["profile"])
app.include_router(settings_router.router, prefix="/api", tags=["settings"])
app.include_router(settings_users.router, prefix="/api", tags=["settings-users"])
app.include_router(integrations.router)
app.include_router(mcp_proxy.router, prefix="/api", tags=["mcp"])
app.include_router(mcp_waitlist.router)
app.include_router(dashboard.router)
app.include_router(monitoring.router)
app.include_router(reports.router)
app.include_router(video.router)
app.include_router(file_manager.router)
app.include_router(video_control.router)
app.include_router(remote_sessions.router, prefix="/api/v1")
app.include_router(remote_sessions.router, prefix="/api")
app.include_router(iot_consumer.router)
app.include_router(terminal_inventory.router)
app.include_router(subscriptions.router, prefix="/api/v1")
app.include_router(subscriptions.router, prefix="/api", include_in_schema=False)
app.include_router(hub.router)
app.include_router(archive.router)
