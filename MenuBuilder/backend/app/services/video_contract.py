"""Media 3.0.0 negotiation and publisher lifecycle.

This layer does not acquire leases or authorize users. Its caller must verify
the device/tenant and the live publisher lease before preparing any media route.
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import time
from collections.abc import Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
from uuid import UUID, uuid4, uuid5

from fastapi import HTTPException
from jsonschema import Draft202012Validator, FormatChecker
from jsonschema.exceptions import ValidationError
from pydantic import BaseModel, ConfigDict
from pydantic import ValidationError as ModelValidationError

from app.config import settings
from app.services.camera_contract import (
    extended_camera,
    media_contract_options,
)
from app.services.camera_media_clock import camera_media_deadline
from app.services.camera_video import CameraVideoState
from app.services.iot_client import IotPlatformClient
from app.services.media_orchestrator_client import (
    MediaOrchestratorClient,
    MediaOrchestratorError,
    MediaSessionConflictError,
    media_lease_deadline,
)

logger = logging.getLogger(__name__)
CodecPolicy = Literal["auto", "h264", "h265"]


def verify_browser_codec(
    browser_codecs: dict[str, Any] | None,
    codec: str,
    *,
    observed_at_ms: int | None = None,
    legacy: bool = False,
) -> None:
    if browser_codecs is None:
        return
    from app.services.camera_video import BrowserCodecs

    try:
        browser = BrowserCodecs.model_validate(browser_codecs)
    except ModelValidationError as exc:
        raise HTTPException(
            422, detail={"code": "browser_capabilities_invalid"}
        ) from exc
    # A browser report is a negotiation hint, not a lease or authorization token.
    # Legacy H264 still negotiates SDP when the capability API is unavailable.
    if legacy:
        if browser.h264 is False:
            raise HTTPException(422, detail={"code": "browser_codec_unsupported"})
        return
    now_ms = observed_at_ms if observed_at_ms is not None else int(time.time() * 1000)
    if not (
        browser.checked_at_ms - 5000 <= now_ms < browser.valid_until_ms
        and 0 < browser.valid_until_ms - browser.checked_at_ms <= 60000
        and getattr(browser, codec) is True
    ):
        raise HTTPException(422, detail={"code": "browser_codec_unsupported"})


SCHEMA = json.loads(
    (Path(__file__).parent.parent / "contracts/media-v3.schema.json").read_text(
        encoding="utf-8"
    )
)
VALIDATORS = {
    key: Draft202012Validator(
        dict(SCHEMA, oneOf=[{"$ref": f"#/$defs/{key}"}]), format_checker=FormatChecker()
    )
    for key in SCHEMA["$defs"]
}


class IotVideoState(BaseModel):
    """Authorized HTTP projection, distinct from the frozen MQTT READY event."""

    model_config = ConfigDict(extra="forbid")
    version: Literal[2]
    contract_version: Literal[3]
    sn: str
    lease_id: UUID
    agent_instance_id: UUID
    operation_id: UUID
    command_id: UUID
    stream_instance_id: UUID
    confirmation: Literal["agent_ready"] | None = None
    result: str
    state: Literal["starting", "running", "stopping", "stopped", "failed"]
    resolved_codec: Literal["h264", "h265"]
    descriptor: dict[str, Any]
    actual_descriptor: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    reason: str | None = None


def validate_iot_state(value: dict[str, Any]) -> dict[str, Any]:
    try:
        model = (
            CameraVideoState if "camera_contract_revision" in value else IotVideoState
        )
        result = model.model_validate(value).model_dump(mode="json")
    except ModelValidationError as exc:
        raise HTTPException(502, detail={"code": "invalid_video_contract"}) from exc
    validate_video("descriptor", result["descriptor"])
    if (
        "camera_contract_revision" in result
        and result["descriptor"]["source_type"] != "camera"
    ):
        raise HTTPException(502, detail={"code": "invalid_video_contract"})
    if result["actual_descriptor"] is not None:
        validate_video("descriptor", result["actual_descriptor"])
        if result["actual_descriptor"] != result["descriptor"]:
            raise HTTPException(409, detail={"code": "descriptor_mismatch"})
    if result["resolved_codec"] != result["descriptor"]["tracks"][0]["codec"]:
        raise HTTPException(409, detail={"code": "descriptor_mismatch"})
    if result.get("error") is not None:
        validate_video("error_detail", result["error"])
    return result


async def load_video_status(
    iot: IotPlatformClient,
    sn: str,
    *,
    org_id: int,
    user: dict[str, Any],
    camera_contract: str | None = None,
    expected_stream_instance_id: str | None = None,
    channel: str | None = None,
) -> dict[str, Any]:
    """Enrich an authorized lease snapshot via IoT's full video-state reader."""
    status = await iot.remote_input_status(
        sn,
        org_id=org_id,
        user=user,
        include_video=settings.video_contract_v2_enabled,
        camera_contract=camera_contract,
        **({"channel": channel} if channel == "desktop" else {}),
    )
    lease = status.get("lease") or {}
    if (
        not settings.video_contract_v2_enabled
        or not lease.get("lease_id")
        or lease.get("scope") == "view"
    ):
        return status
    if "video_state" in status:
        status = dict(status)
        raw = status.pop("video_state")
        if raw is None:
            return status
    else:
        # Older app1 versions omit the field. Only those need a separate GET.
        try:
            raw = await iot.remote_video_v2(
                sn,
                "state",
                lease_id=str(lease["lease_id"]),
                org_id=org_id,
                user=user,
                camera_contract=camera_contract or False,
            )
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
            return status
    stream = confirmed_video_stream(
        raw, sn, str(lease["lease_id"]), camera_contract, expected_stream_instance_id
    )
    return dict(status, agent=dict(status.get("agent") or {}, stream=stream))


def confirmed_video_stream(
    raw: dict,
    sn: str,
    lease_id: str,
    camera_contract: str | None,
    expected_stream_instance_id: str | None,
) -> dict:
    stream = validate_iot_state(raw)
    if stream["sn"] != sn or stream["lease_id"] != lease_id:
        raise HTTPException(409, detail={"code": "lease_mismatch"})
    if expected_stream_instance_id and (
        stream["stream_instance_id"] != expected_stream_instance_id
    ):
        raise HTTPException(409, detail={"code": "stream_mismatch"})
    if camera_contract and stream.get("camera_contract_revision") != camera_contract:
        raise HTTPException(409, detail={"code": "camera_contract_not_negotiated"})
    descriptor = stream["descriptor"]
    stream.update(
        mode=descriptor["source_type"],
        source_id=descriptor["source_id"],
        profile=descriptor["profile_id"],
    )
    return stream


def validate_video(definition: str, value: dict[str, Any]) -> dict[str, Any]:
    try:
        if len(json.dumps(value, ensure_ascii=False).encode()) > 32768:
            raise ValueError("oversize")
        VALIDATORS[definition].validate(value)
        if (
            definition == "capabilities"
            and "measured_at_ms" in value
            and value["measured_at_ms"] > value["checked_at_ms"]
        ):
            raise ValueError("measurement cannot follow applicability check")
    except (ValidationError, ValueError, TypeError) as exc:
        # Provider payloads may contain PINs: never return/log the validation instance.
        raise HTTPException(
            502,
            detail={
                "code": "invalid_video_contract",
                "message": "Некорректный ответ видеосервиса",
            },
        ) from exc
    return value


def media_identity(
    sn: str, lease_id: str, stream_id: str, descriptor: dict[str, Any]
) -> dict[str, Any]:
    return {
        "contract_version": 3,
        "sn": sn,
        "lease_id": lease_id,
        "session_id": _media_session_id(stream_id),
        "stream_instance_id": stream_id,
        "descriptor_revision": descriptor["descriptor_revision"],
    }


def _media_session_id(stream_id: str) -> str:
    try:
        return str(uuid5(UUID(stream_id), "media"))
    except ValueError as exc:
        raise HTTPException(502, detail={"code": "invalid_video_contract"}) from exc


def verify_media_response(
    media: dict[str, Any], identity: dict[str, Any], descriptor: dict[str, Any]
) -> None:
    if (
        any(
            media.get(key) != identity[key]
            for key in ("session_id", "lease_id", "stream_instance_id")
        )
        or media.get("publisher", {}).get("sn") != identity["sn"]
        or media.get("publisher", {}).get("stream_instance_id")
        != identity["stream_instance_id"]
        or media.get("descriptor") != descriptor
    ):
        raise HTTPException(409, detail={"code": "descriptor_mismatch"})


def stream_descriptor(status: dict[str, Any]) -> dict[str, Any] | None:
    stream = (status.get("agent") or {}).get("stream") or {}
    descriptor = stream.get("actual_descriptor") or stream.get("descriptor")
    if not isinstance(descriptor, dict):
        return None
    return validate_video("descriptor", descriptor)


def make_stop_command(
    sn: str, lease_id: str, status: dict[str, Any]
) -> dict[str, Any] | None:
    descriptor = stream_descriptor(status)
    if descriptor is None:
        return None
    agent = status.get("agent") or {}
    stream = agent.get("stream") or {}
    if extended_camera(descriptor):
        return dict(
            media_identity(
                sn, lease_id, str(stream.get("stream_instance_id") or ""), descriptor
            ),
            reason="user_stop",
        )
    now = int(time.time() * 1000)
    return validate_video(
        "stop",
        {
            "v": 2,
            "type": "stream_stop",
            "sn": sn,
            "lease_id": lease_id,
            "stream_instance_id": str(stream.get("stream_instance_id") or ""),
            "agent_instance_id": str(
                stream.get("agent_instance_id") or agent.get("agent_instance_id") or ""
            ),
            "command_id": str(uuid4()),
            "issued_at_ms": now,
            "expires_at_ms": now + 5000,
            "descriptor_revision": descriptor["descriptor_revision"],
        },
    )


def verify_publisher_lease(
    status: dict[str, Any], lease_id: str, user: dict[str, Any]
) -> int:
    lease = status.get("lease") or {}
    owners = {str(user[key]) for key in ("sub", "user_id", "id") if user.get(key)}
    if not lease.get("active") or str(lease.get("lease_id") or "") != lease_id:
        raise HTTPException(409, detail={"code": "lease_invalid"})
    if str(lease.get("owner_user_id") or "") not in owners or str(
        lease.get("owner_session_id") or ""
    ) != str(user.get("session_id") or ""):
        raise HTTPException(403, detail={"code": "lease_owner_mismatch"})
    if not user.get("session_id"):
        raise HTTPException(403, detail={"code": "lease_owner_mismatch"})
    if lease.get("scope") not in ("stream", "input"):
        raise HTTPException(403, detail={"code": "stream_scope_required"})
    try:
        return media_lease_deadline(lease.get("expires_at"))
    except MediaOrchestratorError as exc:
        raise HTTPException(410, detail={"code": "expired"}) from exc


def select_hevc_profile(
    capability: dict[str, Any] | None,
    server: dict[str, Any] | None,
    source_id: str,
    profile_id: str,
    now_ms: int,
    agent_id: str | None = None,
    allow_test_camera: bool = False,
    codec: str = "h265",
) -> tuple[dict[str, Any] | None, str]:
    if not capability:
        return None, "capability_unavailable"
    validate_video("capabilities", capability)
    if agent_id and capability["agent_instance_id"] != agent_id:
        return None, "capability_mismatch"
    if capability["source_id"] != source_id:
        return None, "source_mismatch"
    checked, until = capability["checked_at_ms"], capability["valid_until_ms"]
    if not checked <= now_ms < until or not 0 < until - checked <= 60000:
        return None, "stale_capability"
    if not server:
        return None, "server_unavailable"
    validate_video("media_capabilities", server)
    if (
        not server["dependencies_ready"]
        or (codec == "h265" and not server["hevc_runtime_verified"])
        or codec not in server["codecs"]
    ):
        return None, "server_hevc_unavailable"
    unavailable_reason = None
    for entry in capability["video"]:
        if entry["codec"] == codec and entry["status"] != "ready":
            unavailable_reason = entry["reason_code"] or "capability_unavailable"
        if (
            entry["codec"] == codec
            and (
                (entry["backend"] == "media_foundation" and entry["hardware"])
                or (codec == "h264" and entry["backend"] in ("openh264", "ffmpeg"))
                or (
                    allow_test_camera
                    and entry["backend"] == "camera"
                    and source_id.startswith("test-")
                )
            )
            and entry["status"] == "ready"
            and entry["probe_evidence"] == "encoded_sequence"
        ):
            for profile in entry["profiles"]:
                if profile["profile_id"] == profile_id:
                    track = profile["track"]
                    if any(
                        all(
                            track[key] == fmt[key]
                            for key in (
                                "codec",
                                "codec_profile",
                                "packetization",
                                "clock_rate",
                            )
                        )
                        for fmt in server["formats"]
                    ):
                        return copy.deepcopy(track), "ready"
                    return None, "server_format_unsupported"
    return None, unavailable_reason or "profile_unsupported"


async def stop_legacy_route(
    media: MediaOrchestratorClient, sn: str, lease_id: str, stream_id: str | None
):
    try:
        await media.stop_session_for_sn(
            sn=sn,
            lease_id=lease_id,
            stream_instance_id=stream_id,
            reason="stream_stopped",
        )
    except Exception:
        logger.exception("Could not stop media session for terminal %s", sn)


@dataclass(frozen=True, slots=True)
class MediaSession:
    """One authorized lease. Only source selection, proof and clocks vary."""

    iot: IotPlatformClient
    media: MediaOrchestratorClient
    sn: str
    lease_id: str
    org_id: int
    user: dict[str, Any]
    camera_contract: str | None = None

    async def control(
        self, action: str, payload: dict | None = None, **options: Any
    ) -> dict:
        if self.camera_contract:
            options["camera_contract"] = self.camera_contract
        if payload is not None:
            options["payload"] = payload
        return await self.iot.remote_video_v2(
            self.sn,
            action,
            lease_id=self.lease_id,
            org_id=self.org_id,
            user=self.user,
            **options,
        )

    async def publisher_status(self, status: dict) -> dict:
        if (status.get("lease") or {}).get("owner_session_id"):
            return status
        lease = await self.control("lease")
        if lease.get("sn") != self.sn or str(lease.get("lease_id")) != self.lease_id:
            raise HTTPException(409, detail={"code": "lease_mismatch"})
        return dict(status, lease=lease)

    def identity(self, stream_id: str, descriptor: dict) -> dict:
        return media_identity(self.sn, self.lease_id, stream_id, descriptor)

    async def health(self, stream_id: str, descriptor: dict) -> dict:
        identity = self.identity(stream_id, descriptor)
        media = validate_video(
            "media_health", await self.media.video_v2("health", identity)
        )
        verify_media_response(media, identity, descriptor)
        if media["state"] not in ("starting", "active"):
            raise HTTPException(409, detail={"code": "producer_stopped"})
        return media

    async def compensate(
        self, identity: dict, reason: str, producer: dict | None
    ) -> None:
        """Independent cleanup. An unavailable producer cannot strand the route."""
        stop = dict(identity, reason=reason)
        if producer is not None:
            try:
                payload = (
                    stop
                    if self.camera_contract
                    else make_stop_command(
                        self.sn, self.lease_id, {"agent": {"stream": producer}}
                    )
                )
                if payload:
                    await self.control("stop", payload)
            except Exception:
                logger.warning(
                    "Producer compensation failed for %s", self.sn, exc_info=True
                )
        try:
            await self.media.video_v2("stop", stop)
        except Exception:
            logger.warning("Ingress compensation failed for %s", self.sn, exc_info=True)

    async def start(
        self,
        stream_id: str,
        operation_id: str,
        descriptor: dict,
        deadline: int,
        quality_writer_key: str | None,
        *,
        command: dict | None = None,
        clock_id: str | None = None,
        nonce: str | None = None,
        preflight: Callable | None = None,
    ) -> tuple[dict, dict]:
        identity = self.identity(stream_id, descriptor)
        request = validate_video(
            "media_start",
            {
                "contract_version": 3,
                "session_id": identity["session_id"],
                "operation_id": operation_id,
                "publisher": {"sn": self.sn, "stream_instance_id": stream_id},
                "lease_id": self.lease_id,
                "lease_expires_at": deadline,
                "descriptor": descriptor,
            },
        )
        expected = {
            "sn": self.sn,
            "lease_id": self.lease_id,
            "stream_instance_id": stream_id,
            "operation_id": operation_id,
            "descriptor": descriptor,
            "resolved_codec": descriptor["tracks"][0]["codec"],
            "state": "running",
        }
        # A rejected allocation never belonged to us. Only compensate an
        # ambiguous transport result or a route we actually obtained.
        try:
            response = await self.media.video_v2("start", request)
        except MediaSessionConflictError as exc:
            raise HTTPException(409, detail={"code": "media_route_busy"}) from exc
        except MediaOrchestratorError as exc:
            await self.compensate(identity, "partial_start_failed", None)
            raise HTTPException(503, detail={"code": "server_unavailable"}) from exc
        except Exception, asyncio.CancelledError:
            await self.compensate(identity, "partial_start_failed", None)
            raise
        attempted = None
        try:
            media = validate_video("media_response", response)
            verify_media_response(media, identity, descriptor)
            if (
                media["operation_id"] != operation_id
                or not media.get("pin")
                or media["state"] not in ("starting", "active")
            ):
                raise HTTPException(
                    409,
                    detail={
                        "code": "camera_media_prepare_unconfirmed"
                        if self.camera_contract
                        else "descriptor_mismatch"
                    },
                )
            options: dict[str, Any] = {}
            if quality_writer_key is not None:
                options["quality_writer_key"] = quality_writer_key
            if self.camera_contract:
                if not preflight or not nonce or not clock_id:
                    raise HTTPException(
                        409, detail={"code": "camera_start_context_missing"}
                    )
                preflight()
                options["camera_readiness"] = nonce
                expected.update(
                    command_id=operation_id,
                    confirmation="command_ack",
                    media_clock_id=clock_id,
                )
                attempted = request
            else:
                assert command is not None
                now = int(time.time() * 1000)
                if deadline * 1000 <= now:
                    raise HTTPException(410, detail={"code": "expired"})
                budget = 35000 if descriptor["source_type"] == "desktop" else 10000
                command.update(
                    issued_at_ms=now, expires_at_ms=min(now + budget, deadline * 1000)
                )
                expected.update(
                    command_id=command["command_id"],
                    agent_instance_id=command["agent_instance_id"],
                    actual_descriptor=descriptor,
                    confirmation="agent_ready",
                )
                attempted = validate_video("start", command)
            ready = validate_iot_state(
                await self.control("start", attempted, **options)
            )
            if (
                command
                and ready["state"] == "failed"
                and all(
                    ready[k] == expected[k]
                    for k in (
                        "sn",
                        "lease_id",
                        "stream_instance_id",
                        "agent_instance_id",
                    )
                )
            ):
                raise HTTPException(
                    502, detail={"code": ready["reason"], "error": ready["error"]}
                )
            if any(ready.get(k) != v for k, v in expected.items()):
                raise HTTPException(
                    409,
                    detail={
                        "code": "camera_start_unconfirmed"
                        if self.camera_contract
                        else "descriptor_mismatch"
                    },
                )
            return ready, media
        except Exception, asyncio.CancelledError:
            await self.compensate(identity, "partial_start_failed", attempted)
            raise

    async def renew(
        self,
        stream_id: str,
        result: dict,
        raw: dict | None,
        authority: dict | None,
        started: int,
        include_video: bool,
        channel: str | None,
    ) -> None:
        stream = {}
        if raw is not None:
            stream = confirmed_video_stream(
                raw, self.sn, self.lease_id, self.camera_contract, stream_id
            )
            descriptor = stream["descriptor"]
        elif include_video:
            status = await load_video_status(
                self.iot,
                self.sn,
                org_id=self.org_id,
                user=self.user,
                channel=channel,
                camera_contract=self.camera_contract,
                expected_stream_instance_id=stream_id,
            )
            stream = (status.get("agent") or {}).get("stream") or {}
            descriptor = stream_descriptor(status)
        else:
            descriptor = None
        if descriptor is None:
            await self.media.renew_session(
                sn=self.sn,
                lease_id=self.lease_id,
                stream_instance_id=stream_id or None,
                lease_expires_at=media_lease_deadline(result.get("expires_at")),
            )
            return
        if stream.get("stream_instance_id") != stream_id:
            raise HTTPException(409, detail={"code": "stream_mismatch"})
        identity = self.identity(stream_id, descriptor)
        if descriptor["source_type"] == "camera":
            if not self.camera_contract:
                raise HTTPException(
                    409, detail={"code": "camera_session_context_missing"}
                )
            try:
                clock = stream.get("media_clock_id")
                if not isinstance(clock, str):
                    raise HTTPException(
                        409, detail={"code": "camera_media_clock_unavailable"}
                    )
                if authority is None:
                    started = time.monotonic_ns()
                    authority = await self.control("lease")
                expiry = camera_media_deadline(
                    authority,
                    sn=self.sn,
                    lease_id=self.lease_id,
                    user=self.user,
                    roundtrip_ms=(time.monotonic_ns() - started + 999999) // 1000000,
                    expected_clock_id=clock,
                )
            except HTTPException:
                await self.compensate(identity, "media_clock_changed", stream)
                raise
        else:
            expiry = media_lease_deadline(result.get("expires_at"))
        await self.media.video_v2("renew", dict(identity, lease_expires_at=expiry))

    async def _legacy_stop(self):
        try:
            return await self.iot.remote_input_stream_stop(
                lease_id=self.lease_id, org_id=self.org_id, user=self.user
            ), True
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
            if (exc.status_code == 409 and is_known_stopped) or (
                exc.status_code == 504
                and any(
                    c in err_detail
                    for c in ("unsupported", "terminal_timeout", "already", "no active")
                )
            ):
                return {"result": "stopped"}, False
            raise

    @asynccontextmanager
    async def stop(self, status: dict, stream_id: str | None):
        """Close the metering interval at producer STOP, before ingress cleanup."""
        command = make_stop_command(self.sn, self.lease_id, status)
        if command is None:
            result = await self._legacy_stop()
            try:
                yield result
            finally:
                await stop_legacy_route(self.media, self.sn, self.lease_id, stream_id)
            return
        if stream_id and command["stream_instance_id"] != stream_id:
            raise HTTPException(409, detail={"code": "stream_mismatch"})
        stream = status["agent"]["stream"]
        descriptor = stream.get("actual_descriptor") or stream["descriptor"]
        identity = self.identity(command["stream_instance_id"], descriptor)
        result = await self.control("stop", command)
        confirmed = (
            result.pop("_stopped_stream", None) == identity["stream_instance_id"]
            and result.get("state") == "stopped"
            and result.get("sn") == self.sn
            and result.get("lease_id") == self.lease_id
            and result.get("stream_instance_id") == identity["stream_instance_id"]
            and result.get("descriptor") == descriptor
        )
        try:
            yield result, confirmed
        finally:
            await self.media.video_v2(
                "stop",
                dict(identity, reason="publisher_stopped"),
                **media_contract_options(
                    descriptor, camera_contract=self.camera_contract
                ),
            )


class VideoContractOrchestrator:
    def __init__(self, iot: IotPlatformClient, media: MediaOrchestratorClient) -> None:
        self.iot = iot
        self.media = media

    async def availability(
        self,
        sn: str,
        source_id: str,
        profile_id: str,
        org_id: int,
        user: dict[str, Any],
        *,
        fresh: bool = False,
        codec: str = "h265",
    ) -> dict[str, Any]:
        reason = "disabled_by_policy"
        if (
            not settings.video_contract_v2_enabled
            or not settings.l4desk_session_orchestration_enabled
        ):
            return {"hevc_available": False, "reason_code": reason}
        try:
            inventory = await self.iot.remote_video_v2(
                sn,
                "inventory",
                org_id=org_id,
                user=user,
                source_id=source_id if source_id.startswith("disp:") else None,
                profile_id=profile_id if source_id.startswith("disp:") else None,
                refresh=fresh and source_id.startswith("disp:"),
            )
            if (
                set(inventory)
                != {"contract_version", "negotiated_v2", "video_capabilities"}
                or inventory["contract_version"] != 3
                or not isinstance(inventory["negotiated_v2"], bool)
            ):
                return {"hevc_available": False, "reason_code": "capability_mismatch"}
            if not inventory["negotiated_v2"]:
                return {
                    "hevc_available": False,
                    "reason_code": "negotiation_unavailable"
                    if inventory["video_capabilities"] is None
                    else "capability_mismatch",
                }
            capability = inventory["video_capabilities"]
            server = await self.media.video_v2("capabilities")
            track, reason = select_hevc_profile(
                capability,
                server,
                source_id,
                profile_id,
                int(time.time() * 1000),
                allow_test_camera=sn in settings.video_test_camera_sns,
                codec=codec,
            )
            return {
                "hevc_available": track is not None,
                "reason_code": reason,
                "capability": capability,
                "track": track,
            }
        except HTTPException as exc:
            code = exc.detail.get("code") if isinstance(exc.detail, dict) else None
            return {
                "hevc_available": False,
                "reason_code": code or "capability_unavailable",
            }
        except MediaOrchestratorError:
            return {"hevc_available": False, "reason_code": "server_unavailable"}

    async def start(
        self,
        *,
        sn: str,
        lease_id: str,
        policy: CodecPolicy,
        mode: str,
        source_id: str,
        profile_id: str,
        status: dict[str, Any],
        org_id: int,
        user: dict[str, Any],
        browser_codecs: dict[str, Any] | None = None,
        quality_writer_key: str | None = None,
    ) -> dict[str, Any] | None:
        observed_at_ms = int(time.time() * 1000)
        session = MediaSession(self.iot, self.media, sn, lease_id, org_id, user)
        status = await session.publisher_status(status)
        deadline = verify_publisher_lease(status, lease_id, user)
        stream = (status.get("agent") or {}).get("stream") or {}
        if stream.get("state") in ("running", "starting", "restarting"):
            existing = stream_descriptor(status)
            if existing:
                actual = existing["tracks"][0]["codec"]
                if (
                    existing["source_id"] != source_id
                    or existing["profile_id"] != profile_id
                    or existing["source_type"] != mode
                    or policy not in ("auto", actual)
                ):
                    raise HTTPException(409, detail={"code": "conflict"})
                stream_id = str(stream.get("stream_instance_id") or "")
                media = await session.health(stream_id, existing)
                result = self._result(
                    stream_id, actual, existing, media, "already_running"
                )
                result["state"] = stream["state"]
                return result
            if any(
                stream.get(key) != expected
                for key, expected in (
                    ("source_id", source_id),
                    ("profile", profile_id),
                    ("mode", mode),
                )
            ):
                raise HTTPException(409, detail={"code": "conflict"})
            if policy == "h265":
                raise HTTPException(409, detail={"code": "conflict"})
            return None
        agent = status.get("agent") or {}
        if not agent.get("online") or agent.get("stale"):
            raise HTTPException(409, detail={"code": "offline"})
        protocols = agent.get("capabilities")
        if protocols is not None and (
            not isinstance(protocols, list)
            or any(not isinstance(item, str) for item in protocols)
        ):
            raise HTTPException(502, detail={"code": "invalid_video_contract"})
        # Presence is authoritative about advertised protocols. Absence of the
        # opt-in contract is normal for agents predating HEVC, not a v3 error.
        if "video_contract_v2" not in (protocols or []):
            if policy == "h265":
                raise HTTPException(422, detail={"code": "legacy_h264_only"})
            verify_browser_codec(browser_codecs, "h264", legacy=True)
            return None
        requested_codec = (
            "h264"
            if policy == "h264"
            or (
                policy == "auto"
                and browser_codecs is not None
                and browser_codecs.get("h265") is not True
            )
            else "h265"
        )
        # Explicit H264 selection can use CTL v1 without enabling HEVC policy.
        # Route preparation and app1 still authorize/serialize the legacy START.
        if requested_codec == "h264" and (
            not settings.video_contract_v2_enabled
            or not settings.l4desk_session_orchestration_enabled
        ):
            verify_browser_codec(browser_codecs, "h264", legacy=True)
            return None

        async def checked_availability(codec: str) -> dict[str, Any]:
            for refresh in (False, True):
                result = await self.availability(
                    sn, source_id, profile_id, org_id, user, codec=codec, fresh=refresh
                )
                capability = result.get("capability")
                if (
                    capability
                    and agent.get("agent_instance_id")
                    and capability["agent_instance_id"] != agent["agent_instance_id"]
                ):
                    raise HTTPException(409, detail={"code": "capability_mismatch"})
                if not (
                    source_id.startswith("disp:")
                    and result.get("hevc_available")
                    and capability
                    and capability.get("admission_clock") == "issuer_monotonic_v1"
                ):
                    break
            return result

        available = await checked_availability(requested_codec)
        if (
            requested_codec == "h264"
            and available["reason_code"] == "negotiation_unavailable"
        ):
            # This is a deliberate H264 request, not an inference that a false
            # negotiated_v2 proves an old agent. Never use it for explicit HEVC.
            verify_browser_codec(browser_codecs, "h264", legacy=True)
            return None
        capability = available.get("capability")
        unknown_desktop_hevc = (
            source_id.startswith("disp:")
            and available["reason_code"] == "unknown"
            and capability is not None
            and capability.get("source_id") == source_id
            and any(
                entry["codec"] == "h265"
                and entry["status"] != "ready"
                and entry["reason_code"] == "unknown"
                for entry in capability["video"]
            )
        )
        if (
            policy == "auto"
            and requested_codec == "h265"
            and (
                unknown_desktop_hevc
                or available["reason_code"]
                in (
                    "no_hardware_mft",
                    "profile_unsupported",
                    "os_api_unavailable",
                    "server_hevc_unavailable",
                )
            )
        ):
            requested_codec = "h264"
            available = await checked_availability(requested_codec)
        # Native 1.13.54 advertises only HEVC through v3. Its existing H264
        # adapter remains usable. Prefer a real v3 H264 track when advertised;
        # never mask a stale/mismatched capability or a declared encoder failure.
        if (
            requested_codec == "h264"
            and available["reason_code"] == "profile_unsupported"
            and available.get("capability")
            and not any(
                entry["codec"] == "h264" for entry in available["capability"]["video"]
            )
        ):
            verify_browser_codec(browser_codecs, "h264", legacy=True)
            return None
        if not available["hevc_available"]:
            raise HTTPException(
                422,
                detail={
                    "code": available["reason_code"],
                    "message": "Не удалось согласовать видеопоток с терминалом",
                },
            )
        resolved_codec = available["track"]["codec"]
        verify_browser_codec(
            browser_codecs, resolved_codec, observed_at_ms=observed_at_ms
        )
        if not (
            0 < settings.video_proxy_rtp_port <= 65535
            and 0 < settings.video_proxy_rtcp_port <= 65535
        ):
            raise HTTPException(503, detail={"code": "transport_not_configured"})
        capability = available["capability"]
        agent = status.get("agent") or {}
        if (
            not agent.get("online")
            or agent.get("stale")
            or (
                agent.get("agent_instance_id")
                and agent["agent_instance_id"] != capability["agent_instance_id"]
            )
        ):
            raise HTTPException(409, detail={"code": "capability_mismatch"})
        stream_id = str(uuid4())
        operation_id = str(uuid5(UUID(stream_id), "prepare"))
        descriptor = validate_video(
            "descriptor",
            {
                "contract_version": 3,
                "descriptor_revision": str(uuid4()),
                "source_type": mode,
                "source_id": source_id,
                "geometry_generation": capability["binding"]["geometry_generation"],
                "profile_id": profile_id,
                "tracks": [available["track"]],
            },
        )
        command = {
            "v": 2,
            "type": "stream_start",
            "command_id": str(uuid4()),
            "sn": sn,
            "lease_id": lease_id,
            "stream_instance_id": stream_id,
            "operation_id": operation_id,
            "agent_instance_id": capability["agent_instance_id"],
            "capability_revision": capability["capability_revision"],
            "lease_expires_at_ms": deadline * 1000,
            "codec_policy": policy,
            "resolved_codec": resolved_codec,
            "descriptor": descriptor,
            "delivery": {
                "host": "localhost",
                "rtp_port": settings.video_proxy_rtp_port,
                "rtcp_port": settings.video_proxy_rtcp_port,
            },
            "recovery_policy": "stop_on_failure",
        }
        ready, media = await session.start(
            stream_id,
            operation_id,
            descriptor,
            deadline,
            quality_writer_key,
            command=command,
        )
        return dict(
            self._result(stream_id, resolved_codec, descriptor, media, "started"),
            agent_instance_id=ready["agent_instance_id"],
        )

    @staticmethod
    def _result(
        stream_id: str,
        codec: str,
        descriptor: dict[str, Any],
        media: dict[str, Any],
        result: str,
    ) -> dict[str, Any]:
        return {
            "stream_instance_id": stream_id,
            "result": result,
            "state": "running",
            "resolved_codec": codec,
            "descriptor": descriptor,
            "media": media,
        }
