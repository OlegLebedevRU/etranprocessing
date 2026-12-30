from __future__ import annotations

import hashlib
import logging
import re
import secrets
from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from uuid import UUID, uuid4

from etranprocessing_db.inventory import TerminalToolsInventory
from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import Select, String, cast, desc, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import get_current_user
from app.config import settings
from app.database import get_db
from app.models import CertificatePin, EmailVerification, Org, Terminal, User
from app.models_l4desk import L4DeskAuditEvent, L4DeskTerminal
from app.repositories.l4desk_repository import L4DeskRepository
from app.security.permissions import (
    PERMISSION_SETTINGS_TERMINALS_VIEW,
    require_permission,
    require_readonly_guard,
)
from app.services.cert_billing import mask_pin
from app.services.email_service import send_email_with_logging
from app.services.subscriptions import (
    TerminalSubscription,
    can_create_terminal,
    list_subscriptions,
    pilot_enabled,
)
from app.services.terminal_onboarding_service import (
    IssueCertificatePinResponse,
    TerminalOnboardingService,
    TerminalOnboardRequest,
    TerminalOnboardResponse,
    TerminalReadiness,
)
from app.services.terminal_pin_service import TerminalPinService
from app.services.terminal_presence import presence_snapshot
from app.user_store import verify_password

router = APIRouter(prefix="/settings", tags=["settings"])

EMAIL_REGEX = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _check_settings_access(user: dict[str, Any] | None) -> None:
    """Ensure user is authenticated and is role_id in (3, 5) or superuser."""
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Требуется аутентификация",
        )
    is_su = bool(user.get("is_superuser") or user.get("role_id") == 1)
    role_id = int(user.get("role_id", 0))
    if not is_su and role_id not in (3, 5):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Доступ к разделу Настройки разрешен только для пользователей с ролью 3, 5 и суперпользователя",
        )


def _ensure_not_superuser(user: dict[str, Any]) -> None:
    """Ensure superuser cannot modify settings (readonly in this section)."""
    is_su = bool(user.get("is_superuser") or user.get("role_id") == 1)
    if is_su:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Суперпользователь имеет доступ к разделу Настройки только для чтения. Для управления используйте раздел Администрирование.",
        )
    role_id = int(user.get("role_id", 0))
    if role_id not in (3, 5):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Изменение настроек разрешено только для пользователей с ролью 3 или 5",
        )


# --- Schemas ---


class ProfileResponse(BaseModel):
    username: str
    user_id: int
    role: str
    role_id: int
    is_superuser: bool
    is_readonly: bool
    org_id: int
    org_name: str
    email: str | None
    phone: str | None
    timezone: str
    notify_by_email: bool
    send_reports: bool
    is_email_verified: bool
    email_verified_at: str | None


class UpdateProfileRequest(BaseModel):
    phone: str | None = None
    timezone: str | None = None
    notify_by_email: bool | None = None
    send_reports: bool | None = None


class ChangePasswordRequest(BaseModel):
    old_password: str = Field(..., min_length=1)
    new_password: str = Field(..., min_length=6)


class RequestEmailVerificationRequest(BaseModel):
    email: str = Field(..., min_length=3, max_length=255)


class ConfirmEmailOtpRequest(BaseModel):
    code: str = Field(..., min_length=4, max_length=10)


class ConfirmEmailTokenRequest(BaseModel):
    token: str = Field(..., min_length=10)


class TerminalSettingsItem(BaseModel):
    id: int
    device_id: int
    sn: str
    address: str | None
    note: str | None
    timezone: str | None
    is_active: bool
    cert_serial: str | None
    cert_not_valid_after: str | None
    created_at: str | None
    updated_at: str | None
    last_pin_issued_at: str | None = None
    # L4Desk fields
    ordinal: int | None = None
    is_free: bool = False
    readiness: TerminalReadiness | None = None
    provisioning_state: str | None = None
    pin_state: str | None = None
    pin_masked: str | None = None
    last_error: str | None = None
    operation_id: str | None = None
    user_disabled: bool = False
    presence: Literal["online", "offline", "disabled", "unknown"] = "unknown"
    iot_blocked: bool = False
    suite_version: str | None = None
    inventory_published_at: datetime | None = None
    subscription: TerminalSubscription | None = None


class TerminalSettingsListResponse(BaseModel):
    items: list[TerminalSettingsItem]
    total_count: int
    page: int
    page_size: int
    can_create: bool = True
    presence_unavailable: bool = False


class RenewTerminalPinRequest(BaseModel):
    operation_id: UUID


class UpdateTerminalSettingsRequest(BaseModel):
    address: str | None = None
    note: str | None = None
    timezone: str | None = None


class TerminalActivityRequest(BaseModel):
    is_active: bool
    scope: Literal["administrative", "l4desk"] = "administrative"


@router.patch("/terminals/{terminal_id}/activity")
async def set_terminal_activity(
    terminal_id: int,
    req: TerminalActivityRequest,
    user: dict[str, Any] = Depends(require_readonly_guard),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Set the administrative flag; never toggle on retry or alter certificate identity."""
    _check_settings_access(user)
    _ensure_not_superuser(user)
    org_id = int(user.get("org_id", 0))
    if org_id <= 0:
        raise HTTPException(400, "Пользователь не привязан к организации")
    terminal = await db.scalar(
        _visible_terminals_query(org_id)
        .where(Terminal.id == terminal_id)
        .with_for_update(of=Terminal)
    )
    if terminal is None:
        raise HTTPException(404, "Терминал не найден")
    if not terminal.is_active and (req.scope == "l4desk" or req.is_active):
        raise HTTPException(
            403, "Терминал отключён администратором; изменение пользователем запрещено"
        )
    if req.scope == "l4desk":
        if not terminal.l4desk_subscription_enabled:
            raise HTTPException(409, "Терминал не подключён к L4Desk")
        l4 = await db.scalar(
            select(L4DeskTerminal)
            .where(
                L4DeskTerminal.terminal_id == terminal.id,
                L4DeskTerminal.tenant_id == org_id,
                L4DeskTerminal.deleted_at.is_(None),
            )
            .with_for_update()
        )
        if l4 is None:
            raise HTTPException(404, "Подключение L4Desk не найдено")
        if (l4.user_disabled_at is None) != req.is_active:
            l4.user_disabled_at = None if req.is_active else datetime.now(UTC)
            db.add(
                L4DeskAuditEvent(
                    tenant_id=org_id,
                    actor=str(user.get("sub") or user.get("id")),
                    event_type="terminal.l4desk_activity_changed",
                    correlation_id=str(uuid4()),
                    subject_type="terminal",
                    subject_id=str(terminal.id),
                    outcome="applied",
                    details={"enabled": req.is_active},
                )
            )
            await db.commit()
        return {
            "id": terminal.id,
            "is_active": terminal.is_active,
            "user_disabled": l4.user_disabled_at is not None,
        }
    if terminal.is_active != req.is_active:
        if not req.is_active:
            active = await L4DeskRepository(db).get_active_session_by_terminal_id(
                terminal.id
            )
            if active is not None:
                raise HTTPException(
                    409, "Завершите сеанс консоли или видео перед отключением терминала"
                )
        terminal.is_active = req.is_active
        terminal.updated_at = datetime.now(UTC)
        await db.commit()
    return {"id": terminal.id, "is_active": terminal.is_active}


# --- Endpoints: Profile ---


@router.get("/profile", response_model=ProfileResponse)
async def get_profile(
    org_id: int | None = Query(None, description="Org ID for superuser viewing"),
    user: dict[str, Any] = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> ProfileResponse:
    """Get current user & organization profile settings."""
    _check_settings_access(user)
    is_su = bool(user.get("is_superuser") or user.get("role_id") == 1)

    effective_org_id = int(user.get("org_id", 0))
    if is_su and org_id is not None and org_id > 0:
        effective_org_id = org_id

    org: Org | None = None
    if effective_org_id > 0:
        res = await db.execute(select(Org).where(Org.org_id == effective_org_id))
        org = res.scalar_one_or_none()

    org_name = org.org_name if org else "Не выбрана организация"
    email = org.email if org else None
    phone = org.phone if org else None
    tz = org.timezone if org else "Europe/Moscow"
    notify = org.notify_by_email if org else True
    send_rep = getattr(org, "send_reports", True) if org else True
    is_verified = getattr(org, "is_email_verified", False) if org else False
    org_verified_at = org.email_verified_at if org else None
    verified_at = org_verified_at.isoformat() if org_verified_at is not None else None

    return ProfileResponse(
        username=str(user.get("username", "")),
        user_id=int(user.get("id", 0)),
        role=str(user.get("role", "user")),
        role_id=int(user.get("role_id", 3)),
        is_superuser=is_su,
        is_readonly=is_su,
        org_id=effective_org_id,
        org_name=org_name,
        email=email,
        phone=phone,
        timezone=tz,
        notify_by_email=notify,
        send_reports=send_rep,
        is_email_verified=is_verified,
        email_verified_at=verified_at,
    )


@router.patch("/profile", response_model=ProfileResponse)
async def update_profile(
    req: UpdateProfileRequest,
    user: dict[str, Any] = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> ProfileResponse:
    """Update organization profile: phone, timezone, notify_by_email, send_reports (role 3 only)."""
    _check_settings_access(user)
    _ensure_not_superuser(user)

    org_id = int(user.get("org_id", 0))
    if org_id <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Пользователь не привязан к организации",
        )

    res = await db.execute(select(Org).where(Org.org_id == org_id))
    org = res.scalar_one_or_none()
    if not org:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Организация не найдена",
        )

    if req.phone is not None:
        org.phone = req.phone.strip() or None
    if req.timezone is not None:
        tz = req.timezone.strip()
        if tz:
            org.timezone = tz
    if req.notify_by_email is not None:
        org.notify_by_email = req.notify_by_email
    if req.send_reports is not None:
        org.send_reports = req.send_reports

    org.updated_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(org)

    org_verified_at = org.email_verified_at
    verified_at = org_verified_at.isoformat() if org_verified_at is not None else None

    return ProfileResponse(
        username=str(user.get("username", "")),
        user_id=int(user.get("id", 0)),
        role=str(user.get("role", "user")),
        role_id=int(user.get("role_id", 3)),
        is_superuser=False,
        is_readonly=False,
        org_id=org.org_id,
        org_name=org.org_name,
        email=org.email,
        phone=org.phone,
        timezone=org.timezone,
        notify_by_email=org.notify_by_email,
        send_reports=org.send_reports,
        is_email_verified=org.is_email_verified,
        email_verified_at=verified_at,
    )


@router.post("/profile/change-password")
async def change_password(
    req: ChangePasswordRequest,
    user: dict[str, Any] = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Change own password. Allowed ONLY if the organization's email is already verified."""
    _check_settings_access(user)
    _ensure_not_superuser(user)

    org_id = int(user.get("org_id", 0))
    if org_id <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Пользователь не привязан к организации",
        )

    res = await db.execute(select(Org).where(Org.org_id == org_id))
    org = res.scalar_one_or_none()
    if not org:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Организация не найдена",
        )

    # Check that email is confirmed
    if not getattr(org, "is_email_verified", False) or not org.email:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Смена пароля возможна только при ранее подтвержденном email организации. Сначала подтвердите email в профиле.",
        )

    user_id = int(user.get("id", 0))
    u_res = await db.execute(select(User).where(User.id == user_id))
    db_user = u_res.scalar_one_or_none()
    if not db_user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Пользователь не найден",
        )

    # Verify old password
    if not verify_password(req.old_password, db_user.md5_password):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Неверный текущий пароль",
        )

    # Hash new password
    new_hash = hashlib.md5(req.new_password.encode("utf-8")).hexdigest()
    db_user.md5_password = new_hash
    db_user.updated_at = datetime.now(UTC)

    await db.commit()

    return {"ok": True, "message": "Пароль успешно изменен"}


@router.post("/profile/request-email-verification")
async def request_email_verification(
    req: RequestEmailVerificationRequest,
    user: dict[str, Any] = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Request verification code & link for setting or updating organization email."""
    _check_settings_access(user)
    _ensure_not_superuser(user)

    email_clean = str(req.email).strip().lower()
    if not EMAIL_REGEX.match(email_clean):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Указан некорректный адрес электронной почты",
        )

    org_id = int(user.get("org_id", 0))
    if org_id <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Пользователь не привязан к организации",
        )

    res = await db.execute(select(Org).where(Org.org_id == org_id))
    org = res.scalar_one_or_none()
    if not org:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Организация не найдена",
        )

    # Cooldown check: max 1 request every 60 seconds
    recent_check = await db.execute(
        select(EmailVerification)
        .where(
            EmailVerification.org_id == org_id,
            EmailVerification.created_at > datetime.now(UTC) - timedelta(seconds=60),
        )
        .order_by(desc(EmailVerification.created_at))
    )
    recent = recent_check.scalar_one_or_none()
    if recent:
        diff_sec = int(60 - (datetime.now(UTC) - recent.created_at).total_seconds())
        if diff_sec > 0:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Повторная отправка кода возможна через {diff_sec} сек.",
            )

    # Generate token & OTP
    raw_token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
    otp_code = f"{secrets.randbelow(900000) + 100000:06d}"
    expires_at = datetime.now(UTC) + timedelta(hours=24)
    user_id = int(user.get("id", 0)) or None

    verification = EmailVerification(
        org_id=org_id,
        user_id=user_id,
        email=email_clean,
        token_hash=token_hash,
        otp_code=otp_code,
        attempts_left=5,
        expires_at=expires_at,
        is_used=False,
    )
    db.add(verification)
    await db.commit()

    # Build email body and link
    frontend_base = settings.email_frontend_url
    link_line = (
        f"Или перейдите по ссылке:\n{frontend_base}/settings/verify-email?token={raw_token}\n\n"
        if frontend_base
        else ""
    )

    message = (
        f"Здравствуйте!\n\n"
        f"Для подтверждения адреса электронной почты организации «{org.org_name}» в системе etranprocessing используйте код:\n\n"
        f"    {otp_code}\n\n"
        f"{link_line}"
        f"Код и ссылка действительны в течение 24 часов.\n"
        f"Если вы не запрашивали подтверждение email, проигнорируйте это письмо.\n"
    )

    device_id = f"sys-verify-org-{org_id}"
    try:
        await send_email_with_logging(
            db,
            device_id=device_id,
            recipients=[email_clean],
            subject="Подтверждение адреса электронной почты - etranprocessing",
            message=message,
            org_id=org_id,
            user_id=user_id,
        )
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Не удалось отправить письмо с кодом подтверждения: {exc}",
        ) from exc

    return {
        "ok": True,
        "message": "Код подтверждения отправлен на указанный email",
        "email": email_clean,
    }


@router.post("/profile/confirm-email-otp")
async def confirm_email_otp(
    req: ConfirmEmailOtpRequest,
    user: dict[str, Any] = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Confirm email using 6-digit OTP code (role 3 only)."""
    _check_settings_access(user)
    _ensure_not_superuser(user)

    org_id = int(user.get("org_id", 0))
    if org_id <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Пользователь не привязан к организации",
        )

    res = await db.execute(select(Org).where(Org.org_id == org_id))
    org = res.scalar_one_or_none()
    if not org:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Организация не найдена",
        )

    # Find latest unexpired, unused verification for this org
    v_res = await db.execute(
        select(EmailVerification)
        .where(
            EmailVerification.org_id == org_id,
            EmailVerification.is_used.is_(False),
            EmailVerification.expires_at > datetime.now(UTC),
        )
        .order_by(desc(EmailVerification.created_at))
    )
    verification = v_res.scalar_one_or_none()
    if not verification:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Запрос на подтверждение email не найден или срок его действия истек. Запросите новый код.",
        )

    if verification.attempts_left <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Превышено количество попыток ввода кода. Запросите новый код.",
        )

    if verification.otp_code != req.code.strip():
        verification.attempts_left -= 1
        await db.commit()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Неверный код подтверждения. Осталось попыток: {verification.attempts_left}",
        )

    # Success
    verification.is_used = True
    org.email = verification.email
    org.is_email_verified = True
    org.email_verified_at = datetime.now(UTC)
    org.updated_at = datetime.now(UTC)

    await db.commit()
    await db.refresh(org)

    org_verified_at = org.email_verified_at
    return {
        "ok": True,
        "message": "Email успешно подтвержден и привязан к организации",
        "email": org.email,
        "is_email_verified": True,
        "email_verified_at": (
            org_verified_at.isoformat() if org_verified_at is not None else None
        ),
    }


@router.post("/profile/confirm-email-token")
@router.get("/profile/confirm-email-token")
@router.post("/verify-email")
@router.get("/verify-email")
async def confirm_email_token(
    token: str | None = Query(None),
    body: ConfirmEmailTokenRequest | None = None,
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Confirm email using token link (can be called publicly from email link)."""
    raw_token = token or (body.token if body else None)
    if not raw_token:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Токен подтверждения не передан",
        )

    token_hash = hashlib.sha256(raw_token.strip().encode("utf-8")).hexdigest()
    res = await db.execute(
        select(EmailVerification).where(
            EmailVerification.token_hash == token_hash,
            EmailVerification.is_used.is_(False),
            EmailVerification.expires_at > datetime.now(UTC),
        )
    )
    verification = res.scalar_one_or_none()
    if not verification:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Ссылка подтверждения недействительна или срок ее действия истек. Запросите подтверждение повторно.",
        )

    org_res = await db.execute(select(Org).where(Org.org_id == verification.org_id))
    org = org_res.scalar_one_or_none()
    if not org:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Связанная организация не найдена",
        )

    verification.is_used = True
    org.email = verification.email
    org.is_email_verified = True
    org.email_verified_at = datetime.now(UTC)
    org.updated_at = datetime.now(UTC)

    await db.commit()

    return {
        "ok": True,
        "message": "Email успешно подтвержден и привязан к организации",
        "email": org.email,
        "is_email_verified": True,
    }


# --- Endpoints: Terminals ---


def _visible_terminals_query(org_id: int) -> Select[Terminal]:
    deleted = (
        select(L4DeskTerminal.terminal_id)
        .where(
            L4DeskTerminal.terminal_id == Terminal.id,
            L4DeskTerminal.tenant_id == org_id,
            L4DeskTerminal.deleted_at.is_not(None),
        )
        .exists()
    )
    if settings.product_scope_split_enabled:
        return select(Terminal).where(
            Terminal.org_id == org_id,
            or_(Terminal.l4desk_subscription_enabled.is_(False), ~deleted),
        )
    return select(Terminal).where(Terminal.org_id == org_id, ~deleted)


def _device_filter_condition(raw: str):
    """Exact device IDs and inclusive ranges, bounded by the number of clauses."""
    parts = raw.split(",")
    if len(parts) > 100 or len(raw) > 1024:
        raise HTTPException(422, "Укажите не более 100 номеров или диапазонов")
    clauses = []
    for part in parts:
        match = re.fullmatch(r"\s*(\d+)(?:\s*-\s*(\d+))?\s*", part)
        if match is None:
            raise HTTPException(422, "Номера: 773, 1000009 или 1000000-1000010")
        start = int(match[1])
        end = int(match[2]) if match[2] is not None else start
        if start < 1 or end < start or end > 2_147_483_647:
            raise HTTPException(422, "Некорректный диапазон номеров терминалов")
        clauses.append(Terminal.device_id.between(start, end))
    return or_(*clauses)


def _latest_pin_subquery(org_id: int):
    return (
        select(
            CertificatePin.terminal_id.label("terminal_id"),
            func.max(CertificatePin.created_at).label("last_pin_issued_at"),
        )
        .where(CertificatePin.org_id == org_id)
        .group_by(CertificatePin.terminal_id)
        .subquery()
    )


@router.get(
    "/terminals",
    response_model=TerminalSettingsListResponse,
)
async def list_terminals_settings(
    org_id: int | None = Query(None, description="Org ID for superuser viewing"),
    search: str | None = Query(
        None,
        description="Search by device_id (single or comma-separated), sn, address, note",
    ),
    device_filter: str | None = Query(
        None, description="Exact device IDs and inclusive ranges, comma-separated"
    ),
    sort_by: str = Query(
        "device_id",
        description="Sort by field: device_id, created_at, last_pin_issued_at, sn, address",
    ),
    sort_order: str = Query("asc", description="Sort order: asc, desc"),
    page: int = Query(1, ge=1, description="Page number"),
    page_size: int = Query(50, ge=1, le=500, description="Items per page"),
    fetch_all: bool = Query(
        False, alias="all", description="Return all terminals without pagination"
    ),
    user: dict[str, Any] = Depends(
        require_permission(PERMISSION_SETTINGS_TERMINALS_VIEW)
    ),
    db: AsyncSession = Depends(get_db),
    response: Response = None,  # type: ignore[assignment]
    l4desk: bool = Query(False),
    status_filter: Literal["all", "online", "offline", "disabled"] = Query("all"),
) -> TerminalSettingsListResponse:
    """List terminals for current organization with search, sorting and pagination."""
    is_su = bool(user.get("is_superuser") or user.get("role_id") == 1)

    effective_org_id = int(user.get("org_id", 0))
    passed_org_id = org_id if isinstance(org_id, int) else None
    if is_su and passed_org_id is not None and passed_org_id > 0:
        effective_org_id = passed_org_id

    cur_page = page if isinstance(page, int) else 1
    cur_page_size = page_size if isinstance(page_size, int) else 50
    should_fetch_all = bool(fetch_all) if isinstance(fetch_all, bool) else False

    if effective_org_id <= 0:
        return TerminalSettingsListResponse(
            items=[], total_count=0, page=cur_page, page_size=cur_page_size
        )

    query = _visible_terminals_query(effective_org_id)
    is_l4desk = l4desk is True
    connections: dict[int, dict[str, Any]] = {}
    presence_unavailable = False
    finance: dict[int, TerminalSubscription] = {}
    can_create = True
    disabled_ids: set[int] = set()
    if is_l4desk:
        # L4Desk enriches the organization list; enrollment controls admission,
        # not whether a device remains visible in this screen.
        subscriptions = await list_subscriptions(db, effective_org_id)
        finance = {item.terminal_id: item for item in subscriptions}
        can_create = await can_create_terminal(
            db,
            effective_org_id,
            await pilot_enabled(db, effective_org_id),
            subscriptions,
        )
        disabled_ids = {
            item.terminal_id for item in subscriptions if item.user_disabled
        }
        ids = list(
            (await db.scalars(query.with_only_columns(Terminal.device_id))).all()
        )
        try:
            connections = await presence_snapshot(effective_org_id, ids)
        except Exception as exc:  # noqa: BLE001 - Isolate provider failures from metadata reads.
            logging.getLogger(__name__).warning(
                "Terminal presence unavailable: %s", type(exc).__name__
            )
            presence_unavailable = True
        # Missing/unprovisioned device observations are row-level unknown states,
        # not evidence that the presence provider is unavailable.
        disabled = or_(Terminal.is_active.is_(False), Terminal.id.in_(disabled_ids))
        online_ids = [
            identifier
            for identifier, item in connections.items()
            if item.get("is_online") is True and not item.get("is_blocked")
        ]
        if status_filter == "disabled":
            query = query.where(disabled)
        elif status_filter == "online":
            query = query.where(~disabled, Terminal.device_id.in_(online_ids))
        elif status_filter == "offline":
            query = query.where(
                ~disabled,
                Terminal.device_id.in_(connections),
                Terminal.device_id.not_in(online_ids),
            )

    if device_filter and device_filter.strip():
        query = query.where(_device_filter_condition(device_filter))

    if search and isinstance(search, str):
        raw_search = search.strip()
        search_pattern = f"%{raw_search}%"
        comma_ids = [
            int(part.strip())
            for part in raw_search.split(",")
            if part.strip().isdigit()
        ]

        conditions: list[Any] = [
            Terminal.sn.ilike(search_pattern),
            Terminal.address.ilike(search_pattern),
            Terminal.note.ilike(search_pattern),
            Terminal.cert_serial.ilike(search_pattern),
        ]
        if len(comma_ids) > 1:
            conditions.append(Terminal.device_id.in_(comma_ids))
        elif len(comma_ids) == 1:
            conditions.append(Terminal.device_id == comma_ids[0])
            conditions.append(cast(Terminal.device_id, String).ilike(search_pattern))
        else:
            conditions.append(cast(Terminal.device_id, String).ilike(search_pattern))

        query = query.where(or_(*conditions))

    count_query = select(func.count()).select_from(query.subquery())
    total_count = (await db.execute(count_query)).scalar_one()

    # Sorting
    latest_pin = _latest_pin_subquery(effective_org_id)
    query = query.outerjoin(
        latest_pin, latest_pin.c.terminal_id == Terminal.id
    ).add_columns(latest_pin.c.last_pin_issued_at)
    order_str = sort_order if isinstance(sort_order, str) else "asc"
    field_str = sort_by if isinstance(sort_by, str) else "device_id"

    sort_col: Any = Terminal.device_id
    if field_str == "created_at":
        sort_col = Terminal.created_at
    elif field_str == "last_pin_issued_at":
        sort_col = latest_pin.c.last_pin_issued_at
    elif field_str == "sn":
        sort_col = Terminal.sn
    elif field_str == "address":
        sort_col = Terminal.address
    elif field_str == "id":
        sort_col = Terminal.id

    order = sort_col.desc() if order_str.lower() == "desc" else sort_col.asc()
    if field_str == "last_pin_issued_at":
        order = order.nulls_last()
    query = query.order_by(order, Terminal.id.asc())

    if not should_fetch_all:
        query = query.offset((cur_page - 1) * cur_page_size).limit(cur_page_size)

    res = await db.execute(query)
    rows = res.all()
    terminals = [row[0] for row in rows]
    inventory = {}
    if is_l4desk and terminals:
        snapshots = (
            await db.scalars(
                select(TerminalToolsInventory).where(
                    TerminalToolsInventory.tenant_id == effective_org_id,
                    TerminalToolsInventory.terminal_id.in_(
                        [item.id for item in terminals]
                    ),
                )
            )
        ).all()
        inventory = {item.terminal_id: item for item in snapshots}
    pin_times = {row[0].id: row[1] for row in rows}

    # Enrich with L4Desk metadata
    terminal_ids = [t.id for t in terminals]
    l4_map: dict[int, L4DeskTerminal] = {}
    earliest_active_id: int | None = None
    if terminal_ids and effective_org_id > 0:
        repo = L4DeskRepository(db)
        earliest_active_id = await repo.get_earliest_active_terminal_id(
            effective_org_id
        )
        l4_res = await db.execute(
            select(L4DeskTerminal).where(
                L4DeskTerminal.tenant_id == effective_org_id,
                or_(
                    L4DeskTerminal.terminal_id.in_(terminal_ids),
                    L4DeskTerminal.runtime_terminal_id.in_(terminal_ids),
                ),
            )
        )
        for l4_obj in l4_res.scalars().all():
            if isinstance(l4_obj, L4DeskTerminal):
                l4_map[l4_obj.terminal_id] = l4_obj
                if l4_obj.runtime_terminal_id:
                    l4_map[l4_obj.runtime_terminal_id] = l4_obj

    items = []
    for t in terminals:
        l4 = l4_map.get(t.id)
        if l4:
            is_free = (l4.terminal_id == earliest_active_id) and (l4.deleted_at is None)
            if (
                settings.product_scope_split_enabled
                and not t.l4desk_subscription_enabled
            ):
                is_free = False
            is_online = bool(
                t.iot_is_online
                or (
                    l4.last_online_at is not None
                    and (datetime.now(UTC) - l4.last_online_at).total_seconds() < 300
                )
            )
            readiness = TerminalReadiness(
                record="ready" if l4.terminal_id else "pending",
                certificate=(
                    l4.pin_state
                    if l4.pin_state
                    in ("pending", "issued", "consumed", "expired", "failed")
                    else "pending"
                ),
                iot=(
                    l4.provisioning_state
                    if l4.provisioning_state in ("pending", "ready", "failed")
                    else "pending"
                ),
                online="online" if is_online else "offline",
            )
            ordinal = l4.ordinal
            prov_state = l4.provisioning_state
            pin_st = l4.pin_state
            pin_msk = l4.certificate_reference
            last_err = l4.last_error
            op_id = l4.operation_id
        else:
            is_free = False
            readiness = TerminalReadiness(
                record="ready",
                certificate="consumed" if t.cert_serial else "pending",
                iot="ready" if t.iot_provisioned else "pending",
                online="online" if t.iot_is_online else "offline",
            )
            ordinal = None
            prov_state = "ready" if t.iot_provisioned else "pending"
            pin_st = "consumed" if t.cert_serial else "pending"
            pin_msk = mask_pin(t.cert_serial) if t.cert_serial else None
            last_err = None
            op_id = None

        items.append(
            TerminalSettingsItem(
                id=t.id,
                device_id=t.device_id,
                sn=t.sn,
                address=t.address,
                note=t.note,
                timezone=t.timezone,
                is_active=t.is_active,
                cert_serial=t.cert_serial,
                cert_not_valid_after=(
                    t.cert_not_valid_after.isoformat()
                    if t.cert_not_valid_after
                    else None
                ),
                created_at=t.created_at.isoformat() if t.created_at else None,
                updated_at=t.updated_at.isoformat() if t.updated_at else None,
                last_pin_issued_at=(
                    pin_times[t.id].isoformat() if pin_times[t.id] else None
                ),
                ordinal=ordinal,
                is_free=is_free,
                readiness=readiness,
                provisioning_state=prov_state,
                pin_state=pin_st,
                pin_masked=pin_msk,
                last_error=last_err,
                operation_id=op_id,
                user_disabled=bool(
                    l4
                    and t.l4desk_subscription_enabled
                    and l4.user_disabled_at is not None
                ),
                presence=(
                    "disabled"
                    if not t.is_active or t.id in disabled_ids
                    else "unknown"
                    if t.device_id not in connections
                    else "online"
                    if connections[t.device_id].get("is_online") is True
                    and not connections[t.device_id].get("is_blocked")
                    else "offline"
                ),
                iot_blocked=bool(connections.get(t.device_id, {}).get("is_blocked")),
                suite_version=inventory[t.id].suite_version
                if t.id in inventory and inventory[t.id].sn == t.sn
                else None,
                inventory_published_at=inventory[t.id].published_at
                if t.id in inventory and inventory[t.id].sn == t.sn
                else None,
                subscription=finance.get(t.id),
            )
        )

    if response is not None:
        response.headers["X-Total-Count"] = str(total_count)

    return TerminalSettingsListResponse(
        items=items,
        total_count=total_count,
        page=cur_page if not should_fetch_all else 1,
        page_size=cur_page_size if not should_fetch_all else total_count,
        can_create=can_create,
        presence_unavailable=presence_unavailable,
    )


@router.patch("/terminals/{terminal_id}", response_model=TerminalSettingsItem)
@router.put("/terminals/{terminal_id}", response_model=TerminalSettingsItem)
async def update_terminal_settings(
    terminal_id: int,
    req: UpdateTerminalSettingsRequest,
    user: dict[str, Any] = Depends(require_readonly_guard),
    db: AsyncSession = Depends(get_db),
) -> TerminalSettingsItem:
    """Update descriptive fields within the active tenant for owner/admin or superuser."""
    _check_settings_access(user)

    org_id = int(user.get("org_id", 0))
    if org_id <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Пользователь не привязан к организации",
        )

    res = await db.execute(
        select(Terminal).where(Terminal.id == terminal_id, Terminal.org_id == org_id)
    )
    terminal = res.scalar_one_or_none()
    if not terminal:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Терминал не найден или не принадлежит вашей организации",
        )

    # Strictly update ONLY address, note, and timezone
    if "address" in req.model_fields_set:
        terminal.address = (req.address or "").strip() or None
    if "note" in req.model_fields_set:
        terminal.note = (req.note or "").strip() or None
    if "timezone" in req.model_fields_set:
        terminal.timezone = (req.timezone or "").strip() or None

    terminal.updated_at = datetime.now(UTC)
    await db.commit()
    await db.refresh(terminal)

    return TerminalSettingsItem(
        id=terminal.id,
        device_id=terminal.device_id,
        sn=terminal.sn,
        address=terminal.address,
        note=terminal.note,
        timezone=terminal.timezone,
        is_active=terminal.is_active,
        cert_serial=terminal.cert_serial,
        cert_not_valid_after=(
            terminal.cert_not_valid_after.isoformat()
            if terminal.cert_not_valid_after
            else None
        ),
        created_at=(terminal.created_at.isoformat() if terminal.created_at else None),
        updated_at=(terminal.updated_at.isoformat() if terminal.updated_at else None),
    )


# --- Endpoints: L4Desk Terminal Onboarding (L4D-06C-MB) ---


@router.get(
    "/terminals/{terminal_id}/pin", response_model=IssueCertificatePinResponse | None
)
async def get_terminal_pin(
    terminal_id: int,
    response: Response,
    user: dict[str, Any] = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> IssueCertificatePinResponse | None:
    _check_settings_access(user)
    response.headers["Cache-Control"] = "no-store"
    return await TerminalPinService(db).current(terminal_id, user)


@router.post("/terminals/{terminal_id}/pin", response_model=IssueCertificatePinResponse)
async def renew_terminal_pin(
    terminal_id: int,
    req: RenewTerminalPinRequest,
    response: Response,
    user: dict[str, Any] = Depends(require_readonly_guard),
    db: AsyncSession = Depends(get_db),
) -> IssueCertificatePinResponse:
    _check_settings_access(user)
    response.headers["Cache-Control"] = "no-store"
    return await TerminalPinService(db).issue(terminal_id, user, req.operation_id)


@router.get("/terminals/onboard/status")
async def get_terminal_onboarding_status() -> dict[str, Any]:
    """Return whether L4Desk terminal onboarding is enabled and agent release info."""
    return {
        "enabled": settings.is_terminal_onboarding_enabled,
        "agent_release_url": settings.agent_release_url,
        "agent_version": settings.agent_release_version,
    }


@router.post(
    "/terminals",
    response_model=TerminalOnboardResponse,
    status_code=status.HTTP_201_CREATED,
)
@router.post(
    "/terminals/onboard",
    response_model=TerminalOnboardResponse,
    status_code=status.HTTP_201_CREATED,
)
async def onboard_terminal(
    req: TerminalOnboardRequest,
    org_id: int | None = Query(None, description="Org ID for superuser onboarding"),
    user: dict[str, Any] = Depends(require_readonly_guard),
    db: AsyncSession = Depends(get_db),
) -> TerminalOnboardResponse:
    """Create a new business terminal with monotonic tenant order and execute outbox saga."""
    _check_settings_access(user)
    service = TerminalOnboardingService(db)
    return await service.onboard_terminal(
        user=user,
        req=req,
        target_org_id=org_id,
    )


@router.post(
    "/terminals/{terminal_id}/retry",
    response_model=TerminalOnboardResponse,
)
async def retry_terminal_onboarding(
    terminal_id: int,
    user: dict[str, Any] = Depends(require_readonly_guard),
    db: AsyncSession = Depends(get_db),
) -> TerminalOnboardResponse:
    """Retry any pending or failed saga steps for terminal onboarding."""
    _check_settings_access(user)
    service = TerminalOnboardingService(db)
    return await service.retry_terminal_saga(
        user=user,
        terminal_id=terminal_id,
    )


@router.get(
    "/terminals/{terminal_id}/readiness",
    response_model=TerminalOnboardResponse,
)
async def get_terminal_readiness(
    terminal_id: int,
    user: dict[str, Any] = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> TerminalOnboardResponse:
    """Get the four readiness indicators and enrollment metadata for a terminal."""
    _check_settings_access(user)
    service = TerminalOnboardingService(db)
    return await service.get_terminal_readiness(
        user=user,
        terminal_id=terminal_id,
    )


@router.delete("/terminals/{terminal_id}")
async def delete_terminal(
    terminal_id: int,
    user: dict[str, Any] = Depends(require_readonly_guard),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Soft-delete terminal and automatically transfer free quota to next earliest terminal."""
    _check_settings_access(user)
    if settings.product_scope_split_enabled:
        from app.services.product_scope import tenant_product

        if await tenant_product(db, int(user.get("org_id") or 0)) == "classic":
            return await set_terminal_activity(
                terminal_id, TerminalActivityRequest(is_active=False), user, db
            )
    service = TerminalOnboardingService(db)
    return await service.delete_terminal(
        user=user,
        terminal_id=terminal_id,
    )
