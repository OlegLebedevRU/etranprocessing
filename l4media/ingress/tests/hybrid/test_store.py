import asyncio
import json
import secrets
import shutil
import subprocess
import time
from pathlib import Path

import pytest

from app.engine import monotonic_ms
from app.models import ROOT, Fault, Session, validate
from app.store import Store, decode, encode


def session():
    q = json.loads((ROOT / "spec/fixtures/media_start.json").read_bytes())["payload"]
    now = int(time.time())
    q.update(lease_expires_at=now + 60, pin=secrets.token_hex(16))
    return Session(
        format_version=2,
        request=q,
        mountpoint_id=6010,
        rtp_port=6010,
        rtcp_port=6011,
        route_generation=9,
        created_at=now,
        renewed_at=now,
        started_at=now,
        monotonic_deadline_ms=monotonic_ms() + 60000,
    )


def test_pipe_record_and_deadline():
    now = int(time.time())
    value = f"sid|op|publisher|2|2|6010|6011|-|2|31|{now}|{now}|{now}"
    s = decode(value, 7)
    assert encode(s) == value
    assert 0 < s.remaining <= 31
    with pytest.raises(Fault):
        decode(value[: -len(str(now))] + "1", 7)


@pytest.mark.asyncio
@pytest.mark.skipif(not shutil.which("redis-server"), reason="requires local Redis binary")
async def test_real_redis_restart_and_generation(tmp_path: Path):
    path = tmp_path / "redis.sock"
    proc = await asyncio.create_subprocess_exec(
        "redis-server",
        "--port",
        "0",
        "--unixsocket",
        str(path),
        "--save",
        "",
        "--dir",
        str(tmp_path),
        stdout=subprocess.DEVNULL,
    )
    store = Store(f"unix://{path}")
    try:
        for _ in range(100):
            if path.exists():
                break
            await asyncio.sleep(0.02)
        original = session()
        await store.save(original)
        restored = [s async for s in store.restore()]
        assert len(restored) == 1 and restored[0].identity == original.identity
        wrong = original.model_copy(update={"route_generation": 10})
        with pytest.raises(Fault):
            await store.save(wrong)
        stopped = original.model_copy(update={"state": 4})
        await store.save(stopped)
        with pytest.raises(Fault):
            await store.save(original)
        assert not await store.db.exists("media:route:" + original.sn)
        restored = [s async for s in store.restore()]
        assert len(restored) == 1 and not restored[0].active
    finally:
        await store.db.aclose()
        proc.terminate()
        await asyncio.wait_for(proc.wait(), timeout=5)


def test_v2_frozen_fixtures():
    count = 0
    for path in (ROOT / "spec/fixtures").glob("*.json"):
        fixture = json.loads(path.read_bytes())
        definition = fixture.get("definition", "")
        if definition not in {"media_start", "media_stop", "media_renew", "media_identity"}:
            continue
        count += 1
        if fixture["valid"]:
            validate(2, definition, fixture["payload"])
        else:
            with pytest.raises(Fault):
                validate(2, definition, fixture["payload"])
    assert count >= 3
