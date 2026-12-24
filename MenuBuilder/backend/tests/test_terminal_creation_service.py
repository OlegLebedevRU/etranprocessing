"""Canonical terminal identity use case tests (L4D-13-MB-FIX-01)."""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.services.terminal_creation_service import (
    create_terminal_business_record,
    generate_device_sn,
    validate_new_device_id,
)


def test_generate_device_sn_matches_canonical_formula() -> None:
    sn = generate_device_sn(1000001)
    assert sn.startswith("a4b1000001c")
    assert sn[3:10] == "1000001"
    assert sn[10] == "c"
    assert sn[16] == "d"
    assert len(sn) == 23


def test_generate_device_sn_zero_pads_device_id() -> None:
    sn = generate_device_sn(5)
    assert sn.startswith("a4b0000005c")


@pytest.mark.parametrize("device_id", [1, 1_000_001, 1_999_999, 2_000_000, 9_999_999])
def test_validate_manual_device_id(device_id: int) -> None:
    validate_new_device_id(device_id)


@pytest.mark.parametrize("device_id", [-1, 0, 10_000_000])
def test_reject_invalid_device_id(device_id: int) -> None:
    with pytest.raises(HTTPException) as exc:
        validate_new_device_id(device_id)
    assert exc.value.status_code == 422


@pytest.mark.anyio
async def test_manual_device_id_must_be_free() -> None:
    db = AsyncMock(spec=AsyncSession)
    db.get.return_value = MagicMock(site_mode="classic")
    db.execute.return_value = MagicMock()
    db.execute.return_value.scalar_one_or_none.return_value = 42
    with pytest.raises(HTTPException) as exc:
        await create_terminal_business_record(db, org_id=1, device_id=5)
    assert exc.value.status_code == 409
    db.add.assert_not_called()


def test_user_supplied_sn_is_not_part_of_request_model() -> None:
    from app.services.terminal_onboarding_service import TerminalOnboardRequest

    req = TerminalOnboardRequest.model_validate(
        {"sn": "SN-USER-HACK", "name": "POS", "device_id": 1}
    )
    assert not hasattr(req, "sn") or getattr(req, "sn", None) is None
    assert req.name == "POS"
    # extra fields ignored: device_id must not be accepted as a request field
    assert not hasattr(req, "device_id") or getattr(req, "device_id", None) is None
