import asyncio
import contextlib
import json
import logging
import time
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

import websockets
import websockets.exceptions
from fastapi import (
    APIRouter,
    Depends,
    Header,
    HTTPException,
    Query,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.responses import JSONResponse

from app.auth import (
    decode_token,
    get_current_user,
    require_tenant_context,
    resolve_org_id,
)
from app.config import settings
from app.database import async_session, get_db
from app.models_l4desk import L4DeskRemoteSession
from app.repositories.l4desk_repository import L4DeskRepository
from app.routers.video import (
    _get_ingress_status,
    _verify_device_access,
    clear_mountpoint_pin,
    create_video_session,
    set_mountpoint_stream_instance,
)
from app.security.permissions import (
    ALL_PERMISSIONS,
    PERMISSION_VIDEO_VIEW,
    require_permission,
)
from app.services.camera_contract import (
    camera_result_state_options,
    camera_session_operation_id,
    camera_session_state_options,
    media_contract_options,
)
from app.services.camera_media_clock import camera_media_deadline
from app.services.camera_quality_candidate import CameraQualityCandidate
from app.services.iot_client import iot_client
from app.services.media_orchestrator_client import (
    MediaOrchestratorError,
    media_lease_deadline,
    media_orchestrator_client,
)
from app.services.remote_session_metering import (
    checkpoint_due,
    checkpoint_remote_session,
    close_remote_session,
    initial_metering_cursor,
)
from app.services.remote_session_policy import get_remote_session_policy
from app.services.video_contract import (
    VideoContractOrchestrator,
    confirmed_video_stream,
    load_video_status,
    make_stop_command,
    media_identity,
    stream_descriptor,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/video", tags=["video-control"])


async def _close_local_session(
    db: AsyncSession,
    terminal_id: int,
    session_type: str,
    reason: str,
    *,
    confirmed_end: bool = True,
    at: datetime | None = None,
    expected_provider_session_id: str | None = None,
) -> L4DeskRemoteSession | None:
    """Close one session; only a confirmed provider end includes the tail."""
    return await close_remote_session(
        db,
        terminal_id=terminal_id,
        session_type=session_type,
        reason=reason,
        at=at or datetime.now(UTC),
        confirmed_end=confirmed_end,
        expected_provider_session_id=expected_provider_session_id,
    )


async def _reconcile_stale_video_session(
    db: AsyncSession,
    *,
    terminal_id: int,
    sn: str,
    org_id: int,
    user: dict[str, Any],
    active_session: L4DeskRemoteSession | None,
) -> L4DeskRemoteSession | None:
    """Waive an old video tail only when app1 confirms its epoch is gone."""
    if (
        not isinstance(active_session, L4DeskRemoteSession)
        or active_session.session_type != "video"
    ):
        return active_session
    status_data = await iot_client.remote_input_status(
        sn,
        org_id=org_id,
        user=user,
        channel=active_session.media_channel,
    )
    lease = status_data.get("lease") or {}
    stream = (status_data.get("agent") or {}).get("stream") or {}
    stream_id = str(
        lease.get("stream_instance_id") or stream.get("stream_instance_id") or ""
    )
    stream_state = str(lease.get("stream_state") or stream.get("state") or "")
    old_stream_id = active_session.provider_session_id or ""
    if not old_stream_id:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={"code": "video_session_state_unconfirmed"},
        )
    old_epoch_gone = (
        lease.get("active") is False
        or stream_state in ("stopped", "failed")
        or (stream_state == "running" and stream_id and stream_id != old_stream_id)
    )
    if old_epoch_gone:
        closed = await close_remote_session(
            db,
            terminal_id=terminal_id,
            session_type="video",
            reason="provider_end_unconfirmed",
            at=datetime.now(UTC),
            confirmed_end=False,
            expected_provider_session_id=old_stream_id,
        )
        if closed is not None:
            return None
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "video_session_changed_during_reconcile"},
        )
    if (
        lease.get("active") is True
        and stream_state in ("running", "restarting")
        and stream_id == old_stream_id
    ):
        return active_session
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail={"code": "video_session_state_unconfirmed"},
    )


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------


class ControlStatusAgent(BaseModel):
    online: bool = False
    desktop_available: bool = False
    screen: dict[str, Any] | None = None
    last_seen_at: str | None = None
    stale: bool = False
    inventory: dict[str, Any] | None = None
    stream: dict[str, Any] | None = None


class ControlStatusLease(BaseModel):
    active: bool = False
    mine: bool = False
    lease_id: str | None = None
    scope: str | None = None
    owner_role: str | None = None
    owner_masked: str | None = None
    owner_user_id: str | None = None
    expires_at: str | None = None
    stream_instance_id: str | None = None
    selected_desktop_id: str | None = None


class ControlStatusResponse(BaseModel):
    agent: ControlStatusAgent
    lease: ControlStatusLease


class LeaseAcquireRequest(BaseModel):
    channel: Literal["camera", "desktop"] | None = None
    scope: str = "input"
    ttl_sec: int | None = None
    session_id: str | None = None


class ScopeUpgradeRequest(BaseModel):
    scope: str


class ControlLeaseResponse(BaseModel):
    lease_id: str
    expires_at: str
    keepalive_sec: int
    ws_path: str
    scope: str | None = None
    owner_role: str | None = None
    owner_masked: str | None = None
    owner_user_id: str | None = None
    owner_session_id: str | None = None


class KeepaliveRequest(BaseModel):
    lease_id: str
    generation: int | None = None

    model_config = ConfigDict(extra="ignore")


class StreamStartRequest(BaseModel):
    camera_admission_ticket: str | None = None
    codec_policy: Literal["auto", "h264", "h265"] | None = None
    mode: Literal["desktop", "usb-camera", "camera"]
    source_id: str
    profile: str = "default"
    lease_id: str | None = None
    browser_codecs: dict[str, Any] | None = None


class StreamStopRequest(BaseModel):
    lease_id: str | None = None
    stream_instance_id: str | None = None
    destroy_mountpoint: bool = False

    model_config = ConfigDict(extra="ignore")


class StreamStartResponse(BaseModel):
    stream_instance_id: str
    result: str
    state: str | None = None


class StreamStopResponse(BaseModel):
    result: str


class StreamStateResponse(BaseModel):
    sn: str
    agent: ControlStatusAgent | None = None
    stream: dict[str, Any] | None = None
    ingress: dict[str, Any] | None = None


class ControlEventRequest(BaseModel):
    lease_id: str
    type: Literal["pointer_move", "mouse_click", "key", "key_event", "shortcut_action"]
    x: int | None = Field(default=None, ge=0, le=65535)
    y: int | None = Field(default=None, ge=0, le=65535)
    button: Literal["left", "right"] = "left"
    action: Literal["f12", "alt_f4", "win_d"] | None = None
    client_ref: str | None = Field(default=None, max_length=64)
    kind: Literal["down", "up", "press"] | None = None
    vk: int | None = Field(default=None, ge=0, le=255)
    text: str | None = Field(default=None, max_length=32)

    model_config = ConfigDict(extra="forbid")


class WsInboundMove(BaseModel):
    type: Literal["pointer_move"]
    x: int = Field(ge=0, le=65535)
    y: int = Field(ge=0, le=65535)

    model_config = ConfigDict(extra="forbid")


class WsInboundClick(BaseModel):
    type: Literal["mouse_click"]
    x: int = Field(ge=0, le=65535)
    y: int = Field(ge=0, le=65535)
    button: Literal["left", "right"] = "left"
    client_ref: str | None = Field(default=None, max_length=64)

    model_config = ConfigDict(extra="forbid")


class WsInboundDrag(BaseModel):
    type: Literal["mouse_drag"]
    x: int = Field(ge=0, le=65535)
    y: int = Field(ge=0, le=65535)
    to_x: int = Field(ge=0, le=65535)
    to_y: int = Field(ge=0, le=65535)

    model_config = ConfigDict(extra="forbid")


class WsInboundWheel(BaseModel):
    type: Literal["mouse_wheel"]
    x: int = Field(ge=0, le=65535)
    y: int = Field(ge=0, le=65535)
    delta: int = Field(ge=-1200, le=1200)

    model_config = ConfigDict(extra="forbid")


class WsInboundShortcut(BaseModel):
    type: Literal["shortcut_action"]
    action: Literal["f12", "alt_f4", "win_d"]
    client_ref: str | None = Field(default=None, max_length=64)

    model_config = ConfigDict(extra="forbid")


class WsInboundKey(BaseModel):
    type: Literal["key", "key_event"]
    kind: Literal["down", "up", "press"]
    vk: int = Field(ge=0, le=255)
    text: str | None = Field(default=None, max_length=32)
    client_ref: str | None = Field(default=None, max_length=64)

    model_config = ConfigDict(extra="forbid")


class WsInboundKeepalive(BaseModel):
    type: Literal["keepalive"]
    generation: int | None = None
    lease_id: str | None = None
    request_id: str | None = None

    model_config = ConfigDict(extra="ignore")


class WsInboundRelease(BaseModel):
    type: Literal["release"]
    generation: int | None = None
    lease_id: str | None = None
    reason: str | None = None
    request_id: str | None = None

    model_config = ConfigDict(extra="ignore")


# ---------------------------------------------------------------------------
# Dependencies & Helpers
# ---------------------------------------------------------------------------


async def require_operator_user(
    user: dict[str, Any] = Depends(require_tenant_context),
) -> dict[str, Any]:
    """Dependency: require active tenant context and operator role (1: superuser, 2: admin, 3: user). Blocks role 4."""
    role_id = user.get("role_id")
    is_su = bool(
        user.get("is_superuser", False)
        or user.get("role") in ("superuser", "admin")
        or role_id == 1
    )
    if not is_su and role_id not in (1, 2, 3, 5):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Управление доступно только операторам",
        )
    return user


async def require_remote_control_user(
    user: dict[str, Any] = Depends(require_tenant_context),
) -> dict[str, Any]:
    """Legacy alias for require_operator_user."""
    return await require_operator_user(user)


async def get_ws_user(websocket: WebSocket) -> dict[str, Any] | None:
    """Authenticate WebSocket user from cookie, Authorization header, or query param."""
    if principal := websocket.scope.get("portal_principal"):
        return principal
    # Support test overrides
    app_instance = getattr(websocket, "app", None)
    if app_instance and hasattr(app_instance, "dependency_overrides"):
        override = app_instance.dependency_overrides.get(get_current_user)
        if override:
            res = override()
            user_override = await res if hasattr(res, "__await__") else res
            if user_override:
                return user_override

    token: str | None = None
    if "accessToken" in websocket.cookies:
        token = websocket.cookies["accessToken"]
    elif "authorization" in websocket.headers:
        auth_hdr = websocket.headers["authorization"]
        if auth_hdr.lower().startswith("bearer "):
            token = auth_hdr[7:].strip()
    elif "token" in websocket.query_params:
        token = websocket.query_params["token"]

    if not token:
        nginx_user_id = websocket.headers.get("x-user-id")
        nginx_org_id = websocket.headers.get("x-org-id")
        nginx_role = websocket.headers.get("x-user-role")
        if settings.trust_proxy_identity_headers and nginx_user_id:
            return {
                "sub": nginx_user_id,
                "user_id": int(nginx_user_id) if nginx_user_id.isdigit() else 0,
                "org_id": int(nginx_org_id)
                if nginx_org_id and nginx_org_id.isdigit()
                else 0,
                "role_id": 3,
                "role": nginx_role or "user",
                "is_superuser": False,
                "session_id": f"sess-{nginx_user_id}",
                "permissions": list(ALL_PERMISSIONS),
            }
        return None

    try:
        payload = decode_token(token)
    except Exception:  # noqa: BLE001
        return None

    raw_user_id = payload.get("userId") or payload.get("user_id") or payload.get("sub")
    raw_org_id = payload.get("orgId") or payload.get("org_id") or payload.get("org")
    raw_role_id = payload.get("roleId") or payload.get("role_id")
    role = str(payload.get("role", "user")).lower()

    try:
        user_id = (
            int(raw_user_id)
            if raw_user_id is not None and str(raw_user_id).isdigit()
            else 0
        )
    except TypeError, ValueError:
        user_id = 0

    try:
        org_id = (
            int(raw_org_id)
            if raw_org_id is not None and str(raw_org_id).isdigit()
            else None
        )
    except TypeError, ValueError:
        org_id = None

    try:
        role_id = (
            int(raw_role_id)
            if raw_role_id is not None and str(raw_role_id).isdigit()
            else 3
        )
    except TypeError, ValueError:
        role_id = 3

    role_names = {1: "superuser", 2: "admin", 3: "user", 4: "viewer"}
    if role.isdigit():
        role = role_names.get(int(role), "user")

    if role == "viewer" or role_id == 4:
        role = "viewer"
        role_id = 4

    username = payload.get("username") or payload.get("sub") or str(user_id)
    is_su = bool(
        (payload.get("is_superuser") or role in ("superuser", "admin") or role_id == 1)
        and role_id != 4
    )
    if is_su and role not in ("superuser", "admin"):
        role = "superuser"

    user_perms = list(payload.get("permissions") or [])
    if role_id in (1, 2, 3) or is_su:
        user_perms = list(ALL_PERMISSIONS)

    session_id = str(
        payload.get("session_id")
        or payload.get("sid")
        or payload.get("jti")
        or f"sess-{user_id}"
    )

    return {
        "sub": str(payload.get("sub") or username or user_id),
        "user_id": user_id,
        "username": username,
        "org_id": org_id,
        "role_id": role_id,
        "role": role,
        "is_superuser": is_su,
        "session_id": session_id,
        "permissions": user_perms,
    }


# ---------------------------------------------------------------------------
# REST Endpoints
# ---------------------------------------------------------------------------


@router.get(
    "/devices/{device_id}/control/status",
    response_model=ControlStatusResponse,
)
async def get_device_control_status(
    device_id: int,
    user: dict[str, Any] = Depends(require_permission(PERMISSION_VIDEO_VIEW)),
    db: AsyncSession = Depends(get_db),
) -> ControlStatusResponse:
    """Fetch terminal remote control status (agent presence, inventory, stream & active lease). Accessible to roles 1-3 and role 4 with video:view."""
    terminal = await _verify_device_access(device_id, user, db)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)
    raw = await iot_client.remote_input_status(
        sn=terminal.sn,
        org_id=org_id,
        user=user,
    )
    agent_data = raw.get("agent") or {}
    lease_data = raw.get("lease") or {}
    owner_user_id = lease_data.get("owner_user_id")
    current_sub = str(user.get("sub", ""))
    user_id_str = str(user.get("user_id", ""))
    mine = bool(
        lease_data.get("active")
        and owner_user_id
        and (str(owner_user_id) == current_sub or str(owner_user_id) == user_id_str)
    )

    return ControlStatusResponse(
        agent=ControlStatusAgent(
            online=bool(agent_data.get("online", False)),
            desktop_available=bool(agent_data.get("desktop_available", False)),
            screen=agent_data.get("screen"),
            last_seen_at=agent_data.get("last_seen_at"),
            stale=bool(agent_data.get("stale", False)),
            inventory=agent_data.get("inventory"),
            stream=agent_data.get("stream"),
        ),
        lease=ControlStatusLease(
            active=bool(lease_data.get("active", False)),
            mine=mine,
            lease_id=str(lease_data.get("lease_id"))
            if lease_data.get("lease_id")
            else None,
            scope=lease_data.get("scope"),
            owner_role=lease_data.get("owner_role"),
            owner_masked=lease_data.get("owner_masked"),
            owner_user_id=str(owner_user_id) if owner_user_id else None,
            expires_at=lease_data.get("expires_at"),
            stream_instance_id=str(lease_data.get("stream_instance_id"))
            if lease_data.get("stream_instance_id")
            else None,
            selected_desktop_id=lease_data.get("selected_desktop_id"),
        ),
    )


def require_console_role(user: dict[str, Any]) -> None:
    if user.get("role_id") not in (1, 5):
        raise HTTPException(403, "Console requires role 1 or 5")


@router.get("/console-admission", include_in_schema=False)
async def console_admission(
    request: Request,
    original_uri: Annotated[str, Header(alias="X-Original-URI")],
    user: dict[str, Any] = Depends(get_current_user),
) -> Response:
    from urllib.parse import parse_qs

    require_console_role(user)
    origin = urlsplit(request.headers.get("origin", ""))
    if (
        origin.scheme not in {"http", "https"}
        or origin.netloc != request.headers.get("host")
        or origin.scheme != request.headers.get("x-forwarded-proto")
    ):
        raise HTTPException(403)
    if not user.get("exp"):
        raise HTTPException(401)
    uri = urlsplit(original_uri)
    prefix = "/api/internal/v1/diagnostics/ws/devices/"
    sn = uri.path.removeprefix(prefix)
    if (
        uri.scheme
        or uri.netloc
        or not uri.path.startswith(prefix)
        or not sn
        or "/" in sn
    ):
        raise HTTPException(403)
    try:
        query = parse_qs(uri.query, max_num_fields=8)
        (lease,) = query["lease_id"]
        (org,) = query["org_id"]
        uuid.UUID(lease)
        org_id = int(org)
    except ValueError, KeyError:
        raise HTTPException(403) from None
    if org_id <= 0 or (user["role_id"] != 1 and user.get("org_id") != org_id):
        raise HTTPException(403)
    return Response(
        status_code=204,
        headers={
            "X-Console-Expires": str(int(user["exp"])),
            "X-Console-Org": str(org_id),
            "X-Console-User": str(user["sub"]),
            "X-Console-Session": str(user["session_id"]),
            "Cache-Control": "no-store",
        },
    )


@router.post(
    "/devices/{device_id}/control/lease",
    response_model=ControlLeaseResponse,
    status_code=status.HTTP_201_CREATED,
)
async def acquire_device_control_lease(
    device_id: int,
    body: LeaseAcquireRequest | None = None,
    user: dict[str, Any] = Depends(require_tenant_context),
    db: AsyncSession = Depends(get_db),
) -> ControlLeaseResponse:
    """Acquire exclusive lease for terminal according to role matrix."""
    scope = body.scope if body and body.scope else "input"
    ttl_sec = body.ttl_sec if body else None
    canonical_session_id = str(user.get("session_id") or "")
    if (
        body
        and body.session_id
        and canonical_session_id
        and body.session_id != canonical_session_id
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "session_id_mismatch"},
        )

    role_id = int(user.get("role_id", 3))
    is_strictly_superuser = bool(role_id == 1 or user.get("role") == "superuser")
    is_operator = bool(
        is_strictly_superuser
        or role_id in (1, 2, 3, 5)
        or user.get("role") in ("superuser", "admin", "user")
    )

    if scope == "console":
        require_console_role(user)
    elif scope in ("input", "stream"):
        if not is_operator:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Управление доступно только операторам",
            )
    elif scope == "view":
        if role_id == 4:
            user_permissions = user.get("permissions") or []
            if (
                PERMISSION_VIDEO_VIEW not in user_permissions
                and "*" not in user_permissions
            ):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Доступ к данному разделу не предоставлен",
                )
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Недопустимый уровень аренды: {scope}",
        )

    terminal = await _verify_device_access(device_id, user, db, require_active=True)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)

    policy = get_remote_session_policy(user)
    session_type_for_scope = "console" if scope == "console" else "video"
    decision = await policy.evaluate_session_request(
        tenant_id=org_id,
        terminal=terminal,
        session_type=session_type_for_scope,
        user=user,
        db=db,
    )
    if not decision.allowed:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": decision.error_code or "policy_denied",
                "message": decision.reason or "Сессия отклонена политикой",
            },
        )

    repo = L4DeskRepository(db)
    channel = body.channel if body and scope == "stream" else None
    active_sess = (
        await repo.get_active_session_by_terminal_id(terminal.id, channel=channel)
        if channel
        else await repo.get_active_session_by_terminal_id(terminal.id)
    )
    active_sess = await _reconcile_stale_video_session(
        db,
        terminal_id=terminal.id,
        sn=terminal.sn,
        org_id=org_id,
        user=user,
        active_session=active_sess,
    )
    if (
        isinstance(active_sess, L4DeskRemoteSession)
        and active_sess.session_type != session_type_for_scope
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "session_busy",
                "message": (
                    f"Терминал {terminal.sn} занят активной сессией "
                    f"({active_sess.session_type}). Автоматическое переключение запрещено."
                ),
            },
        )

    if scope == "input":
        try:
            status_data = await iot_client.remote_input_status(
                terminal.sn, org_id=org_id, user=user
            )
            stream_info = (status_data.get("agent") or {}).get("stream") or {}
            if stream_info.get("state") == "running" and stream_info.get("mode") in (
                "usb-camera",
                "camera",
            ):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Ввод запрещён в режиме трансляции камеры (требуется рабочий стол)",
                )
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.warning("Could not pre-check stream status for input lease: %s", exc)

    custom_user = dict(user)
    if body and body.session_id and not canonical_session_id:
        custom_user["session_id"] = body.session_id

    res = await iot_client.remote_input_acquire_lease(
        sn=terminal.sn,
        scope=scope,
        ttl_sec=ttl_sec,
        org_id=org_id,
        user=custom_user,
        **(
            {"channel": body.channel}
            if body and body.channel and scope == "stream"
            else {}
        ),
    )
    lease_id = str(res["lease_id"])
    if scope == "console":
        await repo.ensure_l4desk_terminal(
            terminal_id=terminal.id,
            tenant_id=terminal.org_id,
            sn=terminal.sn,
            correlation_id=f"lease-console-{lease_id}",
        )
        user_db_id = None
        with contextlib.suppress(Exception):
            user_db_id = (
                int(user["id"])
                if "id" in user
                else int(user["user_id"])
                if "user_id" in user
                else None
            )
        if not active_sess:
            opened_at = datetime.now(UTC)
            await repo.create_remote_session(
                tenant_id=terminal.org_id,
                terminal_id=terminal.id,
                operation_id=f"op-console-{lease_id}",
                correlation_id=f"corr-console-{lease_id}",
                session_type="console",
                requested_by_user_id=user_db_id,
                provider_session_id=lease_id,
                state="active",
                active_at=opened_at,
                last_cursor=initial_metering_cursor(opened_at),
            )
            await db.commit()

    return ControlLeaseResponse(
        lease_id=lease_id,
        expires_at=str(res["expires_at"]),
        keepalive_sec=res.get("keepalive_sec", 15),
        ws_path=f"/api/v1/video/devices/{device_id}/control/ws/{lease_id}",
        scope=res.get("scope", scope),
        owner_role=res.get("owner_role"),
        owner_masked=res.get("owner_masked"),
        owner_user_id=str(res.get("owner_user_id"))
        if res.get("owner_user_id")
        else None,
        owner_session_id=str(res.get("owner_session_id"))
        if res.get("owner_session_id")
        else None,
    )


@router.post(
    "/devices/{device_id}/control/scope",
    response_model=ControlLeaseResponse,
    status_code=status.HTTP_200_OK,
)
async def change_device_control_scope(
    device_id: int,
    body: ScopeUpgradeRequest,
    user: dict[str, Any] = Depends(require_operator_user),
    db: AsyncSession = Depends(get_db),
) -> ControlLeaseResponse:
    """Change lease scope on app1."""
    terminal = await _verify_device_access(device_id, user, db, require_active=True)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)

    role_id = int(user.get("role_id", 3))
    if body.scope == "console" and role_id not in (1, 3, 5):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Доступ к консоли разрешён ролям 1, 3 и 5",
        )

    status_data = await iot_client.remote_input_status(
        terminal.sn, org_id=org_id, user=user
    )
    if body.scope == "input":
        stream_info = (status_data.get("agent") or {}).get("stream") or {}
        if stream_info.get("state") == "running" and stream_info.get("mode") in (
            "usb-camera",
            "camera",
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Ввод запрещён в режиме трансляции камеры (требуется рабочий стол)",
            )

    lease_info = status_data.get("lease") or {}
    if not lease_info.get("active") or not lease_info.get("lease_id"):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Нет активной аренды для изменения scope",
        )
    lease_id = str(lease_info["lease_id"])

    res = await iot_client.remote_input_change_scope(
        lease_id=lease_id,
        scope=body.scope,
        org_id=org_id,
        user=user,
    )
    return ControlLeaseResponse(
        lease_id=lease_id,
        expires_at=str(res.get("expires_at", "")),
        keepalive_sec=res.get("keepalive_sec", 15),
        ws_path=f"/api/v1/video/devices/{device_id}/control/ws/{lease_id}",
        scope=res.get("scope", body.scope),
        owner_role=res.get("owner_role"),
        owner_masked=res.get("owner_masked"),
        owner_user_id=str(res.get("owner_user_id"))
        if res.get("owner_user_id")
        else None,
        owner_session_id=str(res.get("owner_session_id"))
        if res.get("owner_session_id")
        else None,
    )


@router.get("/devices/{device_id}/inventory")
async def get_device_inventory(
    device_id: int,
    refresh: int = Query(0, ge=0, le=1),
    contract_version: int | None = Query(None, ge=3, le=3),
    source_id: str = Query("", max_length=63),
    profile_id: Literal["low", "default"] = Query("low"),
    user: dict[str, Any] = Depends(require_permission(PERMISSION_VIDEO_VIEW)),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Fetch terminal hardware/display/camera inventory."""
    terminal = await _verify_device_access(device_id, user, db)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)
    try:
        inv = await iot_client.remote_input_inventory(
            sn=terminal.sn,
            refresh=refresh,
            org_id=org_id,
            user=user,
        )
    except HTTPException as exc:
        if exc.status_code == status.HTTP_409_CONFLICT and refresh:
            inv = await iot_client.remote_input_inventory(
                sn=terminal.sn,
                refresh=0,
                org_id=org_id,
                user=user,
            )
        else:
            raise

    displays = list(inv.get("displays") or [])
    cameras = list(inv.get("cameras") or [])

    if not displays:
        with contextlib.suppress(Exception):
            status_data = await iot_client.remote_input_status(
                terminal.sn, org_id=org_id, user=user
            )
            agent_data = status_data.get("agent") or {}
            if agent_data.get("desktop_available") or agent_data.get("screen"):
                screen = agent_data.get("screen") or {}
                w = screen.get("virtual_width") or 1920
                h = screen.get("virtual_height") or 1080
                x = screen.get("virtual_x") or 0
                y = screen.get("virtual_y") or 0
                displays.append(
                    {
                        "id": "0",
                        "desktop_id": "0",
                        "name": "Основной экран",
                        "resolution": f"{w}x{h}",
                        "width": w,
                        "height": h,
                        "x": x,
                        "y": y,
                        "is_primary": True,
                        "primary": True,
                        "policy": "input",
                    }
                )

    for d in displays:
        if "id" not in d and "desktop_id" in d:
            d["id"] = str(d["desktop_id"])
        if "desktop_id" not in d and "id" in d:
            d["desktop_id"] = str(d["id"])
        if "is_primary" not in d and "primary" in d:
            d["is_primary"] = bool(d["primary"])
        if "primary" not in d and "is_primary" in d:
            d["primary"] = bool(d["is_primary"])
        if "resolution" not in d and d.get("width") and d.get("height"):
            d["resolution"] = f"{d['width']}x{d['height']}"

    for c in cameras:
        if "id" not in c and "camera_id" in c:
            c["id"] = str(c["camera_id"])
        if "camera_id" not in c and "id" in c:
            c["camera_id"] = str(c["id"])

    result: dict[str, Any] = {"displays": displays, "cameras": cameras}
    if contract_version == 3:
        selected = source_id or str(
            (displays[0] if displays else {}).get("desktop_id") or ""
        )
        available = await VideoContractOrchestrator(
            iot_client, media_orchestrator_client
        ).availability(terminal.sn, selected, profile_id, org_id, user)
        result["video_codecs"] = {
            "hevc_available": available["hevc_available"],
            "reason_code": available["reason_code"],
        }
    return result


@router.post(
    "/devices/{device_id}/stream/start",
    response_model=StreamStartResponse,
    status_code=status.HTTP_200_OK,
)
async def start_device_stream(
    device_id: int,
    body: StreamStartRequest,
    user: dict[str, Any] = Depends(require_operator_user),
    db: AsyncSession = Depends(get_db),
    quality_writer_key: Annotated[
        uuid.UUID | None, Header(alias="X-Video-Quality-Writer")
    ] = None,
) -> StreamStartResponse | JSONResponse:
    """Start or switch media stream on terminal (requires stream lease)."""
    terminal = await _verify_device_access(device_id, user, db, require_active=True)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)

    repo = L4DeskRepository(db)
    active_sess = await repo.get_active_session_by_terminal_id(
        terminal.id, channel=body.mode
    )
    active_sess = await _reconcile_stale_video_session(
        db,
        terminal_id=terminal.id,
        sn=terminal.sn,
        org_id=org_id,
        user=user,
        active_session=active_sess,
    )
    if (
        isinstance(active_sess, L4DeskRemoteSession)
        and active_sess.session_type == "console"
    ):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "session_busy",
                "message": (
                    f"Терминал {terminal.sn} занят активной сессией консоли. "
                    f"Автоматическое переключение на видео запрещено."
                ),
            },
        )

    lease_id = body.lease_id
    if not lease_id:
        status_data = await load_video_status(
            iot_client,
            terminal.sn,
            org_id=org_id,
            user=user,
            channel=body.mode,
            **camera_session_state_options(active_sess),
        )
        lease_info = status_data.get("lease") or {}
        if not lease_info.get("active") or not lease_info.get("lease_id"):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Для запуска трансляции требуется активная аренда",
            )
        lease_id = str(lease_info["lease_id"])

    source_id = body.source_id
    if body.mode == "desktop" and source_id in ("0", "disp", "desktop", ""):
        with contextlib.suppress(Exception):
            inv = await iot_client.remote_input_inventory(
                sn=terminal.sn,
                refresh=0,
                org_id=org_id,
                user=user,
            )
            displays = list(inv.get("displays") or [])
            if displays:
                primary = next(
                    (d for d in displays if d.get("is_primary") or d.get("primary")),
                    displays[0],
                )
                resolved_id = str(primary.get("id") or primary.get("desktop_id") or "")
                if resolved_id:
                    source_id = resolved_id
    elif body.mode == "usb-camera" and source_id in ("0", "cam", "camera", ""):
        with contextlib.suppress(Exception):
            inv = await iot_client.remote_input_inventory(
                sn=terminal.sn,
                refresh=0,
                org_id=org_id,
                user=user,
            )
            cameras = list(inv.get("cameras") or [])
            if cameras:
                cam = cameras[0]
                resolved_id = str(cam.get("id") or cam.get("camera_id") or "")
                if resolved_id:
                    source_id = resolved_id

    media_channel = "exclusive"
    extended = None
    prepared = None
    if body.mode == "camera":
        from pydantic import ValidationError

        from app.services.camera_video import BrowserCodecs, NativeCameraVideo

        try:
            browser = (
                BrowserCodecs.model_validate(body.browser_codecs)
                if body.browser_codecs is not None
                else None
            )
        except ValidationError:
            raise HTTPException(
                422, detail={"code": "camera_browser_capabilities_invalid"}
            ) from None
        extended = await NativeCameraVideo(iot_client, media_orchestrator_client).start(
            terminal=terminal,
            lease_id=lease_id,
            policy=body.codec_policy or "auto",
            source_id=source_id,
            profile_id=body.profile,
            browser=browser,
            user=user,
            admission_ticket=body.camera_admission_ticket,
            **(
                {"quality_writer_key": str(quality_writer_key)}
                if quality_writer_key
                else {}
            ),
        )
        media_channel = extended.pop("media_channel", "exclusive")
    elif body.codec_policy is not None:
        if body.browser_codecs is None:
            raise HTTPException(422, detail={"code": "browser_capabilities_required"})
        current = await load_video_status(
            iot_client,
            terminal.sn,
            org_id=org_id,
            user=user,
            channel=body.mode,
            **camera_session_state_options(active_sess),
        )
        media_channel = (current.get("lease") or {}).get("media_channel", "exclusive")
        extended = await VideoContractOrchestrator(
            iot_client, media_orchestrator_client
        ).start(
            sn=terminal.sn,
            lease_id=lease_id,
            policy=body.codec_policy,
            mode=body.mode,
            source_id=source_id,
            profile_id=body.profile,
            browser_codecs=body.browser_codecs,
            status=current,
            org_id=org_id,
            user=user,
            **(
                {"quality_writer_key": str(quality_writer_key)}
                if quality_writer_key is not None and body.mode == "desktop"
                else {}
            ),
        )
        if extended is None:
            # New H264 requests keep the existing route-before-start adapter.
            prepared = await create_video_session(device_id, user=user, db=db)
    # A failed flush expires the ORM object before compensating STOP.
    sn = terminal.sn
    try:
        res = (
            extended
            if extended is not None
            else await iot_client.remote_input_stream_start(
                lease_id=lease_id,
                mode=body.mode,
                source_id=source_id,
                profile=body.profile,
                org_id=org_id,
                user=user,
            )
        )
        stream_inst_id = str(res.get("stream_instance_id", ""))
        if stream_inst_id:
            camera_context = camera_result_state_options(extended or {})
            session_operation = (
                camera_session_operation_id(stream_inst_id)
                if camera_context
                else f"op-stream-v2-{stream_inst_id}"
                if extended
                else f"op-stream-{stream_inst_id}"
            )
            if not extended:
                set_mountpoint_stream_instance(device_id, stream_inst_id)
            await repo.ensure_l4desk_terminal(
                terminal_id=terminal.id,
                tenant_id=terminal.org_id,
                sn=terminal.sn,
                correlation_id=f"stream-{stream_inst_id}",
            )
            user_db_id = None
            with contextlib.suppress(Exception):
                user_db_id = (
                    int(user["id"])
                    if "id" in user
                    else int(user["user_id"])
                    if "user_id" in user
                    else None
                )
            if not active_sess:
                opened_at = datetime.now(UTC)
                await repo.create_remote_session(
                    tenant_id=terminal.org_id,
                    terminal_id=terminal.id,
                    operation_id=session_operation,
                    correlation_id=f"corr-stream-{stream_inst_id}",
                    session_type="video",
                    requested_by_user_id=user_db_id,
                    provider_session_id=stream_inst_id,
                    state="active",
                    active_at=opened_at,
                    media_channel=media_channel,
                    provider_lease_id=lease_id,
                    last_cursor=initial_metering_cursor(opened_at),
                )
                await db.commit()
            elif active_sess.provider_session_id != stream_inst_id:
                # A deliberate source switch under one still-active provider
                # epoch keeps its metering cursor and takes the new stream id.
                active_sess.provider_session_id = stream_inst_id
                active_sess.provider_lease_id = lease_id
                active_sess.media_channel = media_channel
                if camera_context or str(active_sess.operation_id).startswith(
                    "op-stream-v2-camera"
                ):
                    active_sess.operation_id = session_operation
                await db.commit()
            elif camera_context and active_sess.operation_id != session_operation:
                active_sess.operation_id = session_operation
                await db.commit()
        response = StreamStartResponse(
            stream_instance_id=stream_inst_id,
            result=str(res.get("result", "")),
            state=res.get("state"),
        )
        if body.codec_policy is not None or body.mode == "camera":
            payload = response.model_dump()
            payload["resolved_codec"] = (
                extended["resolved_codec"] if extended else "h264"
            )
            if extended:
                payload["descriptor"] = extended["descriptor"]
                if body.mode == "camera":
                    payload["confirmation"] = extended.get("confirmation")
                    payload["codec_reason"] = extended.get("codec_reason")
                raw_media = extended["media"]
                payload["media"] = {
                    "mountpoint_id": raw_media["mountpoint_id"],
                    "sn": terminal.sn,
                    "janus_ws": raw_media["janus_ws"],
                    "pin": raw_media["pin"],
                    "session_ttl_sec": 600,
                    "stream_instance_id": stream_inst_id,
                    "descriptor": extended["descriptor"],
                }
            elif prepared:
                prepared_payload = (
                    json.loads(bytes(prepared.body))
                    if isinstance(prepared, JSONResponse)
                    else prepared.model_dump()
                )
                payload["media"] = dict(
                    prepared_payload, stream_instance_id=stream_inst_id
                )
            return JSONResponse(payload)
        return response
    except HTTPException as exc:
        err_detail = (
            str(exc.detail)
            if isinstance(exc.detail, str)
            else str(exc.detail.get("code", ""))
            if isinstance(exc.detail, dict)
            else ""
        )
        if prepared is not None:
            # A rejected legacy START must not leave its prepared route behind.
            # The media API checks the lease identity before removing anything.
            await _stop_active_media_session(terminal.sn, lease_id, None)
        if (
            extended is None
            and body.codec_policy is None
            and exc.status_code == status.HTTP_409_CONFLICT
            and "unsupported" in err_detail
        ):
            logger.warning(
                "Terminal %s stream_start not supported by agent (%s), proceeding in legacy streaming mode",
                terminal.sn,
                err_detail,
            )
            fallback_inst_id = str(uuid.uuid4())
            set_mountpoint_stream_instance(device_id, fallback_inst_id)
            return StreamStartResponse(
                stream_instance_id=fallback_inst_id,
                result="started",
                state="running",
            )
        raise
    except Exception:
        # A provider start can succeed before the local session commit fails.
        # Stop that stream so it cannot continue without a billing record.
        logger.exception("Local video session persistence failed for %s", sn)
        if not db.is_active:
            await db.rollback()
        try:
            if extended:
                snapshot = await load_video_status(
                    iot_client,
                    sn,
                    org_id=org_id,
                    user=user,
                    channel=body.mode,
                    **camera_result_state_options(extended),
                )
                stop = make_stop_command(sn, lease_id, snapshot)
                if (
                    stop
                    and stop["stream_instance_id"] == extended["stream_instance_id"]
                ):
                    await iot_client.remote_video_v2(
                        sn,
                        "stop",
                        payload=stop,
                        **media_contract_options(extended["descriptor"]),
                        lease_id=lease_id,
                        org_id=org_id,
                        user=user,
                    )
                identity = media_identity(
                    sn,
                    lease_id,
                    extended["stream_instance_id"],
                    extended["descriptor"],
                )
                await media_orchestrator_client.video_v2(
                    "stop",
                    dict(identity, reason="persistence_failed"),
                    **media_contract_options(extended["descriptor"]),
                )
            else:
                await iot_client.remote_input_stream_stop(
                    lease_id=lease_id,
                    org_id=org_id,
                    user=user,
                )
        except Exception:
            logger.exception("Compensating video stop failed for %s", sn)
        raise


async def _stop_active_media_session(
    sn: str, lease_id: str, stream_instance_id: str | None
) -> None:
    try:
        await media_orchestrator_client.stop_session_for_sn(
            sn=sn,
            lease_id=lease_id,
            stream_instance_id=stream_instance_id,
            reason="stream_stopped",
        )
    except Exception:
        logger.exception("Could not stop media session for terminal %s", sn)


@router.post(
    "/devices/{device_id}/stream/stop",
    response_model=StreamStopResponse,
    status_code=status.HTTP_200_OK,
)
async def stop_device_stream(
    device_id: int,
    body: StreamStopRequest | None = None,
    user: dict[str, Any] = Depends(require_operator_user),
    db: AsyncSession = Depends(get_db),
) -> StreamStopResponse:
    """Stop media stream on terminal."""
    terminal = await _verify_device_access(device_id, user, db)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)

    status_data: dict[str, Any] | None = None
    active_before = await L4DeskRepository(db).get_active_session_by_terminal_id(
        terminal.id, lease_id=body.lease_id if body else None
    )
    # Capture before STOP can close the local row or a new epoch can replace it.
    camera_context = camera_session_state_options(active_before)
    lease_id = body.lease_id if body else None
    if not lease_id:
        status_data = await load_video_status(
            iot_client,
            terminal.sn,
            org_id=org_id,
            user=user,
            channel=getattr(active_before, "media_channel", None),
            **camera_context,
        )
        lease_info = status_data.get("lease") or {}
        if not lease_info.get("active") or not lease_info.get("lease_id"):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Для остановки трансляции требуется активная аренда",
            )
        lease_id = str(lease_info["lease_id"])

    # Before START commits a row, only the lease identifies the target.
    # app1 stops by exact lease, including v2. A lookup by SN here could
    # instead read the other channel and build a STOP for its publisher.
    if isinstance(active_before, L4DeskRemoteSession) and status_data is None:
        try:
            status_data = await load_video_status(
                iot_client,
                terminal.sn,
                org_id=org_id,
                user=user,
                channel=active_before.media_channel,
                **camera_context,
            )
        except HTTPException:
            if settings.video_contract_v2_enabled or str(
                active_before.operation_id
            ).startswith("op-stream-v2-"):
                raise
            logger.warning(
                "Could not verify provider epoch before video stop for %s", terminal.sn
            )
    lease_before = (status_data or {}).get("lease") or {}
    stream_before = ((status_data or {}).get("agent") or {}).get("stream") or {}
    provider_stream_id = str(
        lease_before.get("stream_instance_id")
        or stream_before.get("stream_instance_id")
        or ""
    )
    local_epoch_confirmed = (
        isinstance(active_before, L4DeskRemoteSession)
        and active_before.session_type == "video"
        and lease_before.get("active") is True
        and str(lease_before.get("lease_id") or "") == lease_id
        and (stream_before.get("state") or lease_before.get("stream_state"))
        in ("running", "restarting")
        and bool(provider_stream_id)
        and active_before.provider_session_id == provider_stream_id
    )

    v2_stop = make_stop_command(terminal.sn, lease_id, status_data or {})
    # V2 STOP closes server authority; publication does not confirm producer exit.
    if v2_stop is not None:
        local_epoch_confirmed = False
    try:
        if v2_stop is not None:
            res = await iot_client.remote_video_v2(
                terminal.sn,
                "stop",
                payload=v2_stop,
                **media_contract_options(
                    stream_descriptor(status_data or {}) or {},
                    camera_contract=camera_context.get("camera_contract"),
                ),
                lease_id=lease_id,
                org_id=org_id,
                user=user,
            )
        else:
            res = await iot_client.remote_input_stream_stop(
                lease_id=lease_id,
                org_id=org_id,
                user=user,
            )
        stop_confirmed_at = datetime.now(UTC)
        clear_mountpoint_pin(device_id, lease_id=lease_id)

        repo = L4DeskRepository(db)
        active_sess = await repo.get_active_session_by_terminal_id(
            terminal.id, lease_id=lease_id
        )
        if (
            isinstance(active_before, L4DeskRemoteSession)
            and isinstance(active_sess, L4DeskRemoteSession)
            and active_sess.session_type == "video"
            and active_sess.id == active_before.id
        ):
            await _close_local_session(
                db,
                terminal.id,
                "video",
                "stream_stopped"
                if local_epoch_confirmed
                else "provider_end_unconfirmed",
                at=stop_confirmed_at,
                confirmed_end=local_epoch_confirmed,
                expected_provider_session_id=active_before.provider_session_id
                if isinstance(active_before, L4DeskRemoteSession)
                else None,
            )
        stream_instance_id = (
            active_sess.provider_session_id
            if isinstance(active_sess, L4DeskRemoteSession)
            and active_sess.session_type == "video"
            else None
        )
        if v2_stop is not None:
            descriptor = stream_descriptor(status_data or {})
            assert descriptor is not None
            identity = media_identity(
                terminal.sn, lease_id, v2_stop["stream_instance_id"], descriptor
            )
            await media_orchestrator_client.video_v2(
                "stop",
                dict(identity, reason="publisher_stopped"),
                **media_contract_options(
                    descriptor, camera_contract=camera_context.get("camera_contract")
                ),
            )
        else:
            await _stop_active_media_session(terminal.sn, lease_id, stream_instance_id)
        return StreamStopResponse(result=str(res.get("result", "stopped")))
    except HTTPException as exc:
        err_detail = (
            str(exc.detail).lower()
            if isinstance(exc.detail, str)
            else str(exc.detail.get("code", "")).lower()
            if isinstance(exc.detail, dict)
            else ""
        )
        # Idempotent stop check: only known stopped states are no-op
        # Conflict on owner/session/tenant/epoch must NOT be swallowed!
        is_known_stopped = any(
            c in err_detail
            for c in (
                "already_stopped",
                "no_active_stream",
                "not_running",
                "already",
                "no active",
            )
        ) and not any(
            c in err_detail
            for c in ("owner", "tenant", "epoch", "session", "instance", "mode")
        )
        if v2_stop is None and (
            (exc.status_code == status.HTTP_409_CONFLICT and is_known_stopped)
            or (
                exc.status_code == status.HTTP_504_GATEWAY_TIMEOUT
                and any(
                    c in err_detail
                    for c in ("unsupported", "terminal_timeout", "already", "no active")
                )
            )
        ):
            clear_mountpoint_pin(device_id, lease_id=lease_id)
            repo = L4DeskRepository(db)
            active_sess = await repo.get_active_session_by_terminal_id(
                terminal.id, lease_id=lease_id
            )
            if (
                isinstance(active_before, L4DeskRemoteSession)
                and isinstance(active_sess, L4DeskRemoteSession)
                and active_sess.session_type == "video"
                and active_sess.id == active_before.id
            ):
                await _close_local_session(
                    db,
                    terminal.id,
                    "video",
                    "provider_end_unconfirmed",
                    confirmed_end=False,
                    expected_provider_session_id=active_before.provider_session_id
                    if isinstance(active_before, L4DeskRemoteSession)
                    else None,
                )
            stream_instance_id = (
                active_sess.provider_session_id
                if isinstance(active_sess, L4DeskRemoteSession)
                and active_sess.session_type == "video"
                else None
            )
            await _stop_active_media_session(terminal.sn, lease_id, stream_instance_id)
            return StreamStopResponse(result="stopped")
        raise


class RuntimeQualityRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lease_id: uuid.UUID
    stream_instance_id: uuid.UUID
    writer_key: uuid.UUID
    target_bitrate_kbps: int = Field(ge=100, le=4000)
    raster_step: int | None = Field(default=None, ge=0, le=31)


@router.get("/devices/{device_id}/stream/quality")
async def get_device_stream_quality(
    device_id: int,
    stream_instance_id: uuid.UUID,
    user: dict[str, Any] = Depends(require_permission(PERMISSION_VIDEO_VIEW)),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    terminal = await _verify_device_access(device_id, user, db)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)
    return await iot_client.remote_video_v2(
        terminal.sn,
        "quality-read",
        org_id=org_id,
        user=user,
        payload={"stream_instance_id": str(stream_instance_id)},
    )


@router.post("/devices/{device_id}/stream/quality")
async def set_device_stream_quality(
    device_id: int,
    body: RuntimeQualityRequest | CameraQualityCandidate,
    user: dict[str, Any] = Depends(require_operator_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    terminal = await _verify_device_access(device_id, user, db, require_active=True)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)
    # app1 checks the immutable START owner, including for superusers. Neither
    # device visibility nor an operator role grants runtime quality authority.
    return await iot_client.remote_video_v2(
        terminal.sn,
        "quality-set",
        org_id=org_id,
        user=user,
        lease_id=body.root["lease_id"]
        if isinstance(body, CameraQualityCandidate)
        else str(body.lease_id),
        payload=body.provider_payload()
        if isinstance(body, CameraQualityCandidate)
        else body.model_dump(mode="json", exclude={"lease_id"}, exclude_none=True),
    )


@router.get(
    "/devices/{device_id}/stream/state",
    response_model=StreamStateResponse,
    response_model_exclude_unset=True,
    status_code=status.HTTP_200_OK,
)
async def get_device_stream_state(
    device_id: int,
    contract_version: int | None = Query(None, ge=3, le=3),
    user: dict[str, Any] = Depends(require_permission(PERMISSION_VIDEO_VIEW)),
    db: AsyncSession = Depends(get_db),
    watch: bool = False,
    channel: Literal["desktop", "camera"] | None = None,
) -> StreamStateResponse:
    """Get presence stream state and ingress RTP status."""
    terminal = await _verify_device_access(device_id, user, db)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)
    active_session = (
        await L4DeskRepository(db).get_active_session_by_terminal_id(
            terminal.id, channel=channel
        )
        if contract_version == 3
        else None
    )
    status_data = (
        await load_video_status(
            iot_client,
            terminal.sn,
            org_id=org_id,
            user=user,
            channel=channel or getattr(active_session, "media_channel", None),
            **camera_session_state_options(active_session),
        )
        if contract_version == 3
        else await iot_client.remote_input_status(terminal.sn, org_id=org_id, user=user)
    )
    lease_info = status_data.get("lease") or {}
    stream_info = (status_data.get("agent") or {}).get("stream")
    ingress_stats = (
        None
        if watch
        else await _get_ingress_status(
            terminal.sn
            + (
                ":desktop"
                if getattr(active_session, "media_channel", None) == "desktop"
                else ""
            )
        )
    )

    # Stopped state of current epoch takes priority over stale running cache
    if (
        not lease_info.get("active")
        and stream_info
        and stream_info.get("state") == "running"
    ):
        stream_info = {
            **stream_info,
            "state": "stopped",
            "reason": "lease_expired",
        }

    result = StreamStateResponse(
        sn=terminal.sn,
        stream=stream_info,
        ingress=ingress_stats,
    )
    if watch:
        agent = (status_data.get("agent") or {}) | {"stream": stream_info}
        result.agent = ControlStatusAgent.model_validate(agent)
    return result


@router.post("/devices/{device_id}/control/keepalive")
async def keepalive_device_control_lease(
    device_id: int,
    body: KeepaliveRequest,
    user: dict[str, Any] = Depends(require_permission(PERMISSION_VIDEO_VIEW)),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Extend active control lease."""
    terminal = await _verify_device_access(device_id, user, db, require_active=True)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)
    try:
        active_session = await L4DeskRepository(db).get_active_session_by_terminal_id(
            terminal.id, lease_id=body.lease_id
        )
        camera_context = camera_session_state_options(active_session)
        needs_checkpoint = checkpoint_due(active_session, datetime.now(UTC))
        include_video = (
            isinstance(active_session, L4DeskRemoteSession)
            and active_session.session_type == "video"
            and (
                settings.video_contract_v2_enabled
                or str(active_session.operation_id or "").startswith("op-stream-v2-")
            )
        )
        renew_started = time.monotonic_ns()
        result = await iot_client.remote_input_keepalive(
            lease_id=body.lease_id,
            generation=body.generation,
            org_id=org_id,
            user=user,
            wait_ack=needs_checkpoint,
            include_video=include_video,
            camera_contract=camera_context.get("camera_contract"),
        )
        renew_authority = result.pop("video_lease", None)
        renew_state = result.pop("video_state", None)
        confirmed_at = datetime.now(UTC)
        if (
            isinstance(active_session, L4DeskRemoteSession)
            and active_session.session_type == "video"
            and active_session.provider_session_id
            == str(result.get("stream_instance_id") or "")
        ):
            provider_status = None
            if renew_state is not None:
                stream = confirmed_video_stream(
                    renew_state,
                    terminal.sn,
                    body.lease_id,
                    camera_context.get("camera_contract"),
                    active_session.provider_session_id,
                )
                provider_status = {"agent": {"stream": stream}}
            elif include_video:
                provider_status = await load_video_status(
                    iot_client,
                    terminal.sn,
                    org_id=org_id,
                    user=user,
                    channel=active_session.media_channel,
                    **camera_context,
                )
            descriptor = stream_descriptor(provider_status or {})
            if descriptor is not None:
                current_stream = str(
                    ((provider_status or {}).get("agent") or {})
                    .get("stream", {})
                    .get("stream_instance_id")
                    or ""
                )
                if current_stream != str(result.get("stream_instance_id") or ""):
                    raise HTTPException(409, detail={"code": "stream_mismatch"})
                identity = media_identity(
                    terminal.sn, body.lease_id, current_stream, descriptor
                )
                if descriptor["source_type"] == "camera":
                    selected_camera = camera_context.get("camera_contract")
                    if selected_camera is None:
                        raise HTTPException(
                            409, detail={"code": "camera_session_context_missing"}
                        )
                    try:
                        clock_id = (
                            ((provider_status or {}).get("agent") or {}).get("stream")
                            or {}
                        ).get("media_clock_id")
                        if not isinstance(clock_id, str):
                            raise HTTPException(
                                409, detail={"code": "camera_media_clock_unavailable"}
                            )
                        # Charge the entire keepalive round trip to the lease budget.
                        authority = renew_authority
                        queried_at = renew_started
                        if authority is None:  # Mixed-version rollout.
                            queried_at = time.monotonic_ns()
                            authority = await iot_client.remote_video_v2(
                                terminal.sn,
                                "lease",
                                lease_id=body.lease_id,
                                org_id=org_id,
                                user=user,
                                camera_contract=selected_camera,
                            )
                        elapsed_ms = (
                            time.monotonic_ns() - queried_at + 999999
                        ) // 1000000
                        expiry = camera_media_deadline(
                            authority,
                            sn=terminal.sn,
                            lease_id=body.lease_id,
                            user=user,
                            roundtrip_ms=elapsed_ms,
                            expected_clock_id=clock_id,
                        )
                    except HTTPException:
                        # A retired/missing fixed clock cannot renew or remap this
                        # attempt. Scope both compensations to its exact identity.
                        with contextlib.suppress(Exception):
                            await iot_client.remote_video_v2(
                                terminal.sn,
                                "stop",
                                lease_id=body.lease_id,
                                payload={**identity, "reason": "media_clock_changed"},
                                org_id=org_id,
                                user=user,
                                camera_contract=selected_camera,
                            )
                        with contextlib.suppress(Exception):
                            await media_orchestrator_client.video_v2(
                                "stop", {**identity, "reason": "media_clock_changed"}
                            )
                        raise
                else:
                    expiry = media_lease_deadline(result.get("expires_at"))
                await media_orchestrator_client.video_v2(
                    "renew", dict(identity, lease_expires_at=expiry)
                )
            else:
                await media_orchestrator_client.renew_session(
                    sn=terminal.sn,
                    lease_id=body.lease_id,
                    stream_instance_id=str(result.get("stream_instance_id") or "")
                    or None,
                    lease_expires_at=media_lease_deadline(result.get("expires_at")),
                )
        provider_id = (
            str(result.get("stream_instance_id") or "")
            if isinstance(active_session, L4DeskRemoteSession)
            and active_session.session_type == "video"
            else body.lease_id
        )
        if (
            needs_checkpoint
            and isinstance(active_session, L4DeskRemoteSession)
            and active_session.provider_session_id == provider_id
            and result.get("terminal_healthy") is True
        ):
            await checkpoint_remote_session(
                db,
                terminal_id=terminal.id,
                session_id=active_session.id,
                provider_session_id=provider_id,
                at=confirmed_at,
            )
        return result
    except MediaOrchestratorError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": "media_session_unavailable", "lease_id": body.lease_id},
        ) from exc
    except HTTPException as exc:
        if exc.status_code == status.HTTP_404_NOT_FOUND:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={
                    "code": "lease_not_found",
                    "detail": "Аренда не найдена или срок её действия истёк",
                    "lease_id": body.lease_id,
                    "generation": body.generation,
                },
            ) from exc
        raise


@router.delete(
    "/devices/{device_id}/control/lease/{lease_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def release_device_control_lease(
    device_id: int,
    lease_id: str,
    destroy_mountpoint: bool = Query(False),
    user: dict[str, Any] = Depends(require_permission(PERMISSION_VIDEO_VIEW)),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Release active control lease."""
    terminal = await _verify_device_access(device_id, user, db)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)
    await iot_client.remote_input_release(
        lease_id=lease_id,
        org_id=org_id,
        user=user,
    )
    clear_mountpoint_pin(device_id, lease_id=lease_id)
    if destroy_mountpoint:
        await _stop_active_media_session(terminal.sn, lease_id, None)
    repo = L4DeskRepository(db)
    active_sess = await repo.get_active_session_by_terminal_id(
        terminal.id, lease_id=lease_id
    )
    if isinstance(active_sess, L4DeskRemoteSession):
        await _close_local_session(
            db,
            terminal.id,
            active_sess.session_type,
            "lease_released"
            if active_sess.session_type == "console"
            and active_sess.provider_session_id == lease_id
            else "provider_end_unconfirmed",
            confirmed_end=(
                active_sess.session_type == "console"
                and active_sess.provider_session_id == lease_id
            ),
            expected_provider_session_id=active_sess.provider_session_id,
        )


@router.post("/devices/{device_id}/control/events")
async def send_device_control_event(
    device_id: int,
    event: ControlEventRequest,
    user: dict[str, Any] = Depends(require_operator_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """REST fallback for sending pointer movement, mouse clicks, keyboard events, or shortcut actions."""
    terminal = await _verify_device_access(device_id, user, db, require_active=True)
    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)

    status_data = await iot_client.remote_input_status(
        terminal.sn, org_id=org_id, user=user
    )
    lease_info = status_data.get("lease") or {}
    agent_info = status_data.get("agent") or {}
    stream_info = agent_info.get("stream") or {}

    if lease_info.get("lease_id") or iot_client.base_url:
        if (
            not lease_info.get("active")
            or str(lease_info.get("lease_id")) != event.lease_id
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Недействительная или неактивная аренда управления",
            )
        if lease_info.get("scope", "input") != "input":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Ввод не разрешён: требуется аренда со scope input",
            )
        if stream_info.get("mode") in ("usb-camera", "camera"):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Ввод запрещён в режиме трансляции камеры",
            )

    desktop_id = lease_info.get("selected_desktop_id") or lease_info.get("desktop_id")
    stream_inst_id = str(lease_info.get("stream_instance_id") or "") or None

    if event.type == "pointer_move":
        if event.x is None or event.y is None:
            raise HTTPException(
                status_code=422, detail="x and y are required for pointer_move"
            )
        await iot_client.remote_input_move(
            lease_id=event.lease_id,
            x=event.x,
            y=event.y,
            org_id=org_id,
            user=user,
        )
        return Response(status_code=status.HTTP_202_ACCEPTED)
    elif event.type == "mouse_click":
        if event.x is None or event.y is None:
            raise HTTPException(
                status_code=422, detail="x and y are required for mouse_click"
            )
        return await iot_client.remote_input_click(
            lease_id=event.lease_id,
            x=event.x,
            y=event.y,
            button=event.button,
            client_ref=event.client_ref,
            org_id=org_id,
            user=user,
        )
    elif event.type in ("key", "key_event"):
        if event.kind is None or event.vk is None:
            raise HTTPException(
                status_code=422, detail="kind and vk are required for key event"
            )
        return await iot_client.remote_input_key(
            lease_id=event.lease_id,
            kind=event.kind,
            vk=event.vk,
            text=event.text,
            client_ref=event.client_ref,
            desktop_id=desktop_id,
            stream_instance_id=stream_inst_id,
            org_id=org_id,
            user=user,
        )
    elif event.type == "shortcut_action":
        if event.action is None:
            raise HTTPException(
                status_code=422, detail="action is required for shortcut_action"
            )
        return await iot_client.remote_input_shortcut(
            lease_id=event.lease_id,
            action=event.action,
            client_ref=event.client_ref,
            desktop_id=desktop_id,
            stream_instance_id=stream_inst_id,
            org_id=org_id,
            user=user,
        )


# ---------------------------------------------------------------------------
# WebSocket Proxy Endpoint
# ---------------------------------------------------------------------------


async def _allow_portal_watch(websocket: WebSocket) -> bool:
    # Browser credentials must remain in a cookie; never accept a URL token.
    if "token" in websocket.query_params:
        await websocket.close(code=4401)
        return False
    origin = websocket.headers.get("origin")
    if origin:
        origin_url = urlsplit(origin)
        forwarded_proto = websocket.headers.get("x-forwarded-proto")
        expected_proto = (
            forwarded_proto
            if forwarded_proto in {"http", "https"}
            else "https"
            if websocket.url.scheme == "wss"
            else "http"
        )
        if (
            origin_url.scheme != expected_proto
            or origin_url.netloc != websocket.headers.get("host")
            or origin_url.path
            or origin_url.query
            or origin_url.fragment
        ):
            await websocket.close(code=4403)
            return False
    return True


@router.websocket("/devices/{device_id}/watch/ws")
async def watch_device_status_ws(websocket: WebSocket, device_id: int) -> None:
    """Relay app1 read-only invalidations without exposing its service key."""
    if not await _allow_portal_watch(websocket):
        return
    user = await get_ws_user(websocket)
    if not user:
        await websocket.close(code=4401)
        return
    try:
        role_id = int(user.get("role_id", 0))
    except TypeError, ValueError:
        role_id = 0
    is_su = bool(user.get("is_superuser") or role_id == 1)
    permissions = user.get("permissions") or []
    if (
        role_id == 4
        and PERMISSION_VIDEO_VIEW not in permissions
        and "*" not in permissions
    ):
        await websocket.close(code=4403)
        return
    if not is_su and role_id not in (1, 2, 3, 4, 5):
        await websocket.close(code=4403)
        return

    async with async_session() as db:
        try:
            terminal = await _verify_device_access(device_id, user, db)
        except HTTPException as exc:
            await websocket.close(
                code=4404 if exc.status_code == status.HTTP_404_NOT_FOUND else 4403
            )
            return

    org_id = terminal.org_id if user.get("is_superuser") else resolve_org_id(user)
    if not isinstance(org_id, int) or org_id <= 0 or not iot_client.service_token:
        await websocket.close(code=4403)
        return
    base = iot_client.base_url or "http://app1:8000"
    if base.startswith("https://"):
        ws_base = "wss://" + base[8:]
    elif base.startswith("http://"):
        ws_base = "ws://" + base[7:]
    else:
        ws_base = f"ws://{base}"
    upstream_url = f"{ws_base}/api/internal/v1/remote-input/ws/watch/{terminal.sn}"
    headers = {
        "X-Internal-Service-Key": iot_client.service_token,
        "X-Org-Id": str(org_id),
    }

    closed_by_bff = False
    try:
        async with websockets.connect(
            upstream_url,
            additional_headers=headers,
            open_timeout=settings.remote_control_ws_connect_timeout_sec,
        ) as upstream_ws:
            first = json.loads(await asyncio.wait_for(upstream_ws.recv(), timeout=5))
            if (
                not isinstance(first, dict)
                or first.get("type") != "snapshot"
                or not isinstance(first.get("data"), dict)
                or first["data"].get("sn") != terminal.sn
            ):
                await websocket.close(code=1011)
                closed_by_bff = True
                return
            await websocket.accept()
            # The browser always obtains the sanitized, authoritative REST view.
            await websocket.send_json({"type": "invalidate"})

            async def browser_to_upstream() -> None:
                nonlocal closed_by_bff
                while True:
                    try:
                        await websocket.receive_text()
                    except WebSocketDisconnect:
                        return
                    # The feed is read-only, including at the BFF boundary.
                    await websocket.close(code=4403)
                    closed_by_bff = True
                    return

            async def upstream_to_browser() -> None:
                while True:
                    raw = await upstream_ws.recv()
                    event = json.loads(raw)
                    if isinstance(event, dict) and event.get("type") == "invalidate":
                        notice: dict[str, Any] = {"type": "invalidate"}
                        if event.get("kind") == "stream" and event.get("state") in (
                            "failed",
                            "stopped",
                        ):
                            try:
                                stream_id = str(uuid.UUID(event["stream_instance_id"]))
                            except KeyError, ValueError, TypeError, AttributeError:
                                stream_id = ""
                            if stream_id:
                                notice["stream"] = {
                                    "stream_instance_id": stream_id,
                                    "state": event["state"],
                                    "reason": str(
                                        event.get("reason") or event["state"]
                                    )[:256],
                                }
                        await websocket.send_json(notice)

            from app.services import portal_changes

            with portal_changes.subscribe(org_id, device_id) as watch:

                async def portal_to_browser():
                    while True:
                        kinds = await watch.take()
                        projection, watch.quality = watch.quality, None
                        notice: dict[str, Any] = {"type": "change", "kinds": kinds}
                        if projection is not None:
                            notice["quality"] = projection
                        await websocket.send_json(notice)

                tasks = [
                    asyncio.create_task(browser_to_upstream()),
                    asyncio.create_task(portal_to_browser()),
                    asyncio.create_task(upstream_to_browser()),
                ]
                try:
                    await asyncio.wait(
                        tasks, timeout=60, return_when=asyncio.FIRST_COMPLETED
                    )
                finally:
                    for task in tasks:
                        task.cancel()
                    for task in tasks:
                        with contextlib.suppress(asyncio.CancelledError):
                            await task
    except TimeoutError, OSError, ValueError, websockets.exceptions.WebSocketException:
        logger.warning("Video watch upstream unavailable for device_id=%d", device_id)
    finally:
        if not closed_by_bff:
            with contextlib.suppress(Exception):
                await websocket.close()


@router.websocket("/devices/{device_id}/control/ws/{lease_id}")
async def control_ws_proxy(
    websocket: WebSocket,
    device_id: int,
    lease_id: str,
) -> None:
    """WebSocket bidirectional proxy connecting browser to app1 remote input endpoint."""
    user = await get_ws_user(websocket)
    if not user:
        await websocket.close(code=4401)
        return

    org_id = user.get("org_id")
    role_id = int(user.get("role_id", 3))
    user_perms = user.get("permissions") or []
    is_su = bool(
        user.get("is_superuser", False)
        or user.get("role") in ("superuser", "admin")
        or role_id == 1
    )

    if org_id in (None, 0):
        await websocket.close(code=4403)
        return

    if role_id == 4:
        if PERMISSION_VIDEO_VIEW not in user_perms and "*" not in user_perms:
            await websocket.close(code=4403)
            return
    elif not is_su and role_id not in (1, 2, 3, 5):
        await websocket.close(code=4403)
        return

    async with async_session() as db:
        try:
            terminal = await _verify_device_access(device_id, user, db)
        except HTTPException as exc:
            code = 4404 if exc.status_code == status.HTTP_404_NOT_FOUND else 4403
            await websocket.close(code=code)
            return

    target_org_id = terminal.org_id if is_su else resolve_org_id(user)
    try:
        status_res = await iot_client.remote_input_status(
            sn=terminal.sn,
            org_id=target_org_id,
            user=user,
        )
    except Exception:  # noqa: BLE001
        await websocket.close(code=4403)
        return

    lease_info = status_res.get("lease") or {}
    owner_user_id = str(lease_info.get("owner_user_id") or "")
    current_sub = str(user.get("sub", ""))
    user_id_str = str(user.get("user_id", ""))

    if (
        not lease_info.get("active")
        or str(lease_info.get("lease_id")) != lease_id
        or (not is_su and owner_user_id not in (current_sub, user_id_str))
    ):
        await websocket.close(code=4403)
        return

    if role_id == 4 and lease_info.get("scope") != "view":
        await websocket.close(code=4403)
        return

    agent_info = status_res.get("agent") or {}
    stream_info = agent_info.get("stream") or {}
    is_camera = stream_info.get("mode") in ("usb-camera", "camera")
    is_input_scope = lease_info.get("scope", "input") == "input"
    has_stream_lease = is_input_scope and bool(lease_info.get("stream_instance_id"))

    await websocket.accept()

    session_id = user.get("session_id")
    upstream_url = iot_client.remote_input_ws_url(lease_id, session_id=session_id)
    raw_headers = iot_client._get_headers(org_id=target_org_id, user=user)
    ws_headers = {k: v for k, v in raw_headers.items() if k.lower() != "content-type"}

    click_count = 0
    click_results: list[dict[str, Any]] = []
    close_reason = "normal"
    upstream_close_code: int | None = None

    try:
        async with websockets.connect(
            upstream_url,
            additional_headers=ws_headers,
            open_timeout=settings.remote_control_ws_connect_timeout_sec,
        ) as upstream_ws:

            async def browser_to_upstream() -> None:
                nonlocal click_count, close_reason
                while True:
                    try:
                        raw_msg = await websocket.receive_text()
                    except WebSocketDisconnect:
                        close_reason = "browser_disconnect"
                        break
                    except Exception:  # noqa: BLE001
                        close_reason = "browser_receive_error"
                        break

                    try:
                        data = json.loads(raw_msg)
                        msg_type = data.get("type") if isinstance(data, dict) else None
                        if msg_type == "pointer_move":
                            validated = WsInboundMove.model_validate(data)
                        elif msg_type == "mouse_click":
                            validated = WsInboundClick.model_validate(data)
                            click_count += 1
                        elif msg_type == "mouse_drag":
                            validated = WsInboundDrag.model_validate(data)
                            click_count += 1
                        elif msg_type == "mouse_wheel":
                            validated = WsInboundWheel.model_validate(data)
                            click_count += 1
                        elif msg_type in ("key", "key_event"):
                            validated = WsInboundKey.model_validate(data)
                        elif msg_type == "shortcut_action":
                            validated = WsInboundShortcut.model_validate(data)
                            click_count += 1
                        elif msg_type == "keepalive":
                            validated = WsInboundKeepalive.model_validate(data)
                        elif msg_type == "release":
                            validated = WsInboundRelease.model_validate(data)
                            close_reason = "client_release"
                        else:
                            await websocket.send_text(
                                json.dumps({"type": "error", "code": "invalid_message"})
                            )
                            continue
                    except Exception:  # noqa: BLE001
                        await websocket.send_text(
                            json.dumps({"type": "error", "code": "invalid_message"})
                        )
                        continue

                    if msg_type in (
                        "pointer_move",
                        "mouse_click",
                        "mouse_drag",
                        "mouse_wheel",
                        "key",
                        "key_event",
                        "shortcut_action",
                    ):
                        client_ref = getattr(validated, "client_ref", None)
                        if not is_input_scope:
                            await websocket.send_text(
                                json.dumps(
                                    {
                                        "type": "error"
                                        if msg_type == "pointer_move"
                                        else "click_result",
                                        "result": "nack",
                                        "code": "action_blocked_policy",
                                        "message": "Ввод не разрешён: требуется аренда со scope input",
                                        "client_ref": client_ref,
                                    }
                                )
                            )
                            continue
                        if is_camera:
                            await websocket.send_text(
                                json.dumps(
                                    {
                                        "type": "error"
                                        if msg_type == "pointer_move"
                                        else "click_result",
                                        "result": "nack",
                                        "code": "action_blocked_policy",
                                        "message": "Ввод запрещён в режиме трансляции камеры",
                                        "client_ref": client_ref,
                                    }
                                )
                            )
                            continue

                    payload = validated.model_dump(exclude_none=True)
                    if msg_type in ("key", "key_event"):
                        payload["type"] = "key_event"
                    if msg_type in (
                        "pointer_move",
                        "mouse_click",
                        "mouse_drag",
                        "mouse_wheel",
                        "key",
                        "key_event",
                        "shortcut_action",
                    ):
                        desktop_id = lease_info.get(
                            "selected_desktop_id"
                        ) or lease_info.get("desktop_id")
                        if desktop_id:
                            payload.setdefault("desktop_id", desktop_id)
                        if lease_info.get("stream_instance_id"):
                            payload.setdefault(
                                "stream_instance_id",
                                str(lease_info["stream_instance_id"]),
                            )
                    await upstream_ws.send(json.dumps(payload))
                    if msg_type == "keepalive":
                        logger.info(
                            "WS ctl browser->upstream type=keepalive lease_id=%s generation=%s request_id=%s",
                            lease_id,
                            getattr(validated, "generation", None),
                            getattr(validated, "request_id", None),
                        )
                    elif msg_type == "release":
                        logger.info(
                            "WS ctl browser->upstream type=release lease_id=%s generation=%s reason=%s request_id=%s",
                            lease_id,
                            getattr(validated, "generation", None),
                            getattr(validated, "reason", None),
                            getattr(validated, "request_id", None),
                        )
                        break

            async def upstream_to_browser() -> None:
                nonlocal click_results, close_reason, upstream_close_code
                while True:
                    try:
                        raw_msg = await upstream_ws.recv()
                    except websockets.exceptions.ConnectionClosed as cc:
                        close_reason = f"upstream_closed_{cc.code}"
                        upstream_close_code = cc.code
                        break
                    except Exception:  # noqa: BLE001
                        close_reason = "upstream_receive_error"
                        break

                    if isinstance(raw_msg, bytes):
                        raw_msg = raw_msg.decode("utf-8")

                    with contextlib.suppress(Exception):
                        parsed = json.loads(raw_msg)
                        if isinstance(parsed, dict):
                            out_type = parsed.get("type")
                            if out_type in ("click_result", "action_result"):
                                parsed_lease = parsed.get("lease_id")
                                if parsed_lease and str(parsed_lease) != lease_id:
                                    logger.warning(
                                        "Dropping late %s event for stale lease=%s (current lease=%s)",
                                        out_type,
                                        parsed_lease,
                                        lease_id,
                                    )
                                    continue
                                click_results.append(
                                    {
                                        "command_id": parsed.get("command_id"),
                                        "result": parsed.get("result"),
                                        "code": parsed.get("code"),
                                        "latency_ms": parsed.get("latency_ms"),
                                    }
                                )
                            elif out_type == "lease_revoked":
                                close_reason = "lease_revoked"
                                logger.info(
                                    "Lease revoked upstream lease=%s device_id=%d reason=%s",
                                    lease_id,
                                    device_id,
                                    parsed.get("reason"),
                                )
                            elif out_type == "stream_state":
                                parsed_lease = parsed.get("lease_id")
                                if parsed_lease and str(parsed_lease) != lease_id:
                                    logger.warning(
                                        "Dropping late stream_state event for stale lease=%s (current lease=%s)",
                                        parsed_lease,
                                        lease_id,
                                    )
                                    continue
                                if "lease_id" not in parsed:
                                    parsed["lease_id"] = lease_id
                                if (
                                    "stream_instance_id" not in parsed
                                    and lease_info.get("stream_instance_id")
                                ):
                                    parsed["stream_instance_id"] = str(
                                        lease_info["stream_instance_id"]
                                    )
                                raw_msg = json.dumps(parsed)
                                logger.info(
                                    "Stream state event received upstream lease=%s device_id=%d state=%s stream_instance_id=%s",
                                    lease_id,
                                    device_id,
                                    parsed.get("state"),
                                    parsed.get("stream_instance_id"),
                                )

                    try:
                        await websocket.send_text(raw_msg)
                    except Exception:  # noqa: BLE001
                        close_reason = "browser_send_error"
                        break

            browser_task = asyncio.create_task(browser_to_upstream())
            upstream_task = asyncio.create_task(upstream_to_browser())

            tasks = (browser_task, upstream_task)
            try:
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

    except Exception as exc:  # noqa: BLE001
        close_reason = f"connect_or_relay_error: {exc}"
        logger.warning(
            "WebSocket upstream connection error lease=%s device_id=%d: %s",
            lease_id,
            device_id,
            exc,
        )
    finally:
        with contextlib.suppress(Exception):
            await websocket.close()

        # The video coordinator owns a lease that also carries input. Closing
        # only its control socket must leave the stream and keepalive intact.
        release_lease = not has_stream_lease or close_reason == "client_release"
        if close_reason != "lease_revoked" and release_lease:
            with contextlib.suppress(Exception):
                await iot_client.remote_input_release(
                    lease_id=lease_id,
                    org_id=target_org_id,
                    user=user,
                )
        if release_lease or close_reason == "lease_revoked":
            clear_mountpoint_pin(device_id, lease_id=lease_id)

        logger.info(
            "WebSocket session finished lease=%s device_id=%d sn=%s org_id=%s user=%s close_reason=%s upstream_code=%s clicks=%d results=%s",
            lease_id,
            device_id,
            terminal.sn,
            target_org_id,
            user.get("sub"),
            close_reason,
            upstream_close_code,
            click_count,
            click_results,
        )


@router.websocket("/changes/ws")
async def portal_watch(websocket: WebSocket, org: int, device: int | None = None):
    """List subscriptions expose only tenant presence invalidation. File hints require device access."""
    from app.services import portal_changes

    if not await _allow_portal_watch(websocket):
        return
    user = await get_ws_user(websocket)
    if (
        not user
        or org <= 0
        or (not user.get("is_superuser") and resolve_org_id(user) != org)
    ):
        await websocket.close(code=4403)
        return
    terminal_pk = None
    if device is not None:
        try:
            from typing import cast

            from fastapi import Request

            from app.routers.file_manager import fm_user
            from app.security.permissions import require_permission

            await require_permission("files:read")(cast(Request, websocket), user)
            await fm_user(user)
            async with async_session() as db:
                terminal = await _verify_device_access(device, user, db)
                terminal_pk = terminal.id
                if terminal.org_id != org:
                    raise HTTPException(403)
        except HTTPException:
            await websocket.close(code=4403)
            return
    role = user.get("role_id")
    if role not in (1, 2, 3, 4, 5) or (
        role == 4
        and not {"*", "settings:terminals:view"}.intersection(
            user.get("permissions") or []
        )
    ):
        await websocket.close(code=4403)
        return
    await websocket.accept()
    with portal_changes.subscribe(org, device, terminal_pk) as watch:
        try:
            async with asyncio.timeout(60):
                while True:
                    kinds = await watch.take()
                    allowed = (
                        {"presence", "sync"}
                        if device is None
                        else {"files", "command", "sync"}
                    )
                    if outgoing := sorted(set(kinds) & allowed):
                        await websocket.send_json({"type": "change", "kinds": outgoing})
        except TimeoutError, WebSocketDisconnect, RuntimeError:
            pass
        finally:
            with contextlib.suppress(RuntimeError, OSError):
                await websocket.close()


@router.websocket("/portal/ws")
async def portal_tab(websocket: WebSocket) -> None:
    from functools import partial

    from app.services.portal_socket import Handler, serve

    if not await _allow_portal_watch(websocket):
        return
    if not websocket.headers.get("origin") or not websocket.cookies.get("accessToken"):
        await websocket.close(code=4401)
        return
    from typing import cast

    from fastapi import Request

    try:
        user = await get_current_user(cast(Request, websocket), None)
    except HTTPException as exc:
        await websocket.close(code=4401 if exc.status_code == 401 else 4403)
        return
    expiry = user.get("exp")
    if not user or not isinstance(expiry, (int, float)):
        await websocket.close(code=4401)
        return
    lifetime = expiry - datetime.now(UTC).timestamp()
    if lifetime <= 0:
        await websocket.close(code=4401)
        return
    websocket.scope["portal_principal"] = user

    async def renew(child: WebSocket, device: int, lease: str) -> None:
        await child.accept()
        try:
            await require_permission(PERMISSION_VIDEO_VIEW)(cast(Request, child), user)
            async with async_session() as db:
                await keepalive_device_control_lease(
                    device, KeepaliveRequest(lease_id=lease), user, db
                )
            await child.send_json({"status": 200})
        except HTTPException as exc:
            await child.send_json({"status": exc.status_code, "detail": exc.detail})
        finally:
            await child.close()

    def resolve(message: dict) -> Handler | None:
        device = message.get("device")
        org = message.get("org")
        channel = message.get("channel")
        if device is not None and (
            type(device) is not int or not 0 < device <= 2147483647
        ):
            return None
        if channel == "changes" and type(org) is int and 0 < org <= 2147483647:
            return partial(portal_watch, org=org, device=device)
        if channel in ("admin-events", "licenses", "monitoring", "mqtt-admin"):
            from app.services.portal_views import view

            return partial(view, user=user, message=message)
        if not device:
            return None
        if channel == "watch":
            return partial(watch_device_status_ws, device_id=device)
        if channel in ("control", "renew") and isinstance(message.get("lease"), str):
            try:
                lease_id = str(uuid.UUID(message["lease"]))
            except ValueError:
                return None
            if channel == "renew":
                return partial(renew, device=device, lease=lease_id)
            return partial(control_ws_proxy, device_id=device, lease_id=lease_id)
        return None

    await serve(websocket, resolve, lifetime)
