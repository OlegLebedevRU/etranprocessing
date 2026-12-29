from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient

from app import user_store
from app.main import app


@pytest.fixture
def unavailable(monkeypatch):
    def offline():
        raise TimeoutError("internal detail")

    store = user_store.get_user_store()
    monkeypatch.setattr(store, "_db_available", True)
    monkeypatch.setattr(user_store, "async_session", offline)
    return store


@pytest.mark.anyio
async def test_lookup_failure_is_not_invalid_credentials(unavailable):
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        for route, data in (
            ("login", {"username": "anonymous", "password": str(uuid4())}),
            ("refresh", {"refresh_token": str(uuid4())}),
        ):
            response = await client.post(f"/api/auth/{route}", json=data)
            assert response.status_code == 503
            assert response.headers["Retry-After"] == "30"
            assert "set-cookie" not in response.headers
            assert "internal detail" not in response.text
            assert "временно недоступен" in response.json()["detail"]


@pytest.mark.anyio
async def test_db_failure_does_not_issue_local_session(unavailable):
    before = unavailable._in_memory_sessions.copy()
    with pytest.raises(user_store.AuthStoreUnavailable):
        await unavailable.get_by_id(1)
    with pytest.raises(user_store.AuthStoreUnavailable):
        await unavailable.get_session_by_id(1)
    with pytest.raises(user_store.AuthStoreUnavailable):
        await unavailable.create_session(1, str(uuid4()))
    with pytest.raises(user_store.AuthStoreUnavailable):
        await unavailable.rotate_session(1, str(uuid4()), 100)
    assert before == unavailable._in_memory_sessions
