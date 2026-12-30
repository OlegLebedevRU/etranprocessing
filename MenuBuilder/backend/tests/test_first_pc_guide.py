from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services import first_pc_guide as guide

PORTAL = "https://portal.example.org"
INSTALLER = "https://downloads.example.org/v1/l4setup.exe"


def test_first_pc_links_and_windows_checks():
    message = guide.first_pc_message(PORTAL + "/", INSTALLER)
    for expected in (
        PORTAL + "/terminals",
        PORTAL + "/leo4-signing-root.cer",
        INSTALLER,
        "Leo4 Software Code Signing",
        "SHA-256",
        "Журнал защиты",
        "скачивается редко",
        "Срок кода указан в мастере",
        "Confirm certificate replacement",
        "Оставьте Force reissue выключенным",
        "Открыть видео",
        "карантин",
        "Не отключайте защиту",
        "Сертификат и PIN",
    ):
        assert expected in message


@pytest.mark.parametrize(
    "bad", ["", "http://example.org", "https://example.org/?private=1", "https://["]
)
def test_invalid_links(bad):
    with pytest.raises(ValueError):
        guide.first_pc_message(bad, INSTALLER)
    assert "Установщик Windows из кабинета" not in guide.first_pc_message(PORTAL, bad)


@pytest.mark.anyio
async def test_delivery_is_separate_and_failure_is_nonfatal(monkeypatch, caplog):
    monkeypatch.setattr(
        guide,
        "settings",
        SimpleNamespace(email_frontend_url=PORTAL, agent_release_url=INSTALLER),
    )
    session = MagicMock()
    monkeypatch.setattr(guide, "async_session", session)
    send = AsyncMock(side_effect=RuntimeError("private details"))
    monkeypatch.setattr(guide, "send_email_with_logging", send)
    await guide.send_first_pc_guide("owner@example.org", 42, 17)
    send.assert_awaited_once()
    kwargs = send.await_args.kwargs
    assert kwargs["recipients"] == ["owner@example.org"]
    assert kwargs["org_id"] == 42
    assert kwargs["user_id"] == 17
    assert kwargs["device_id"] == "l4desk-welcome"
    assert "First PC guide failed" in caplog.text
    assert "private details" not in caplog.text
    assert "owner@example.org" not in caplog.text
