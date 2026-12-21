import argparse
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest
import tank

NOW = 1_800_000_000


def event(name, **values):
    return dict(time=datetime.fromtimestamp(NOW, UTC).isoformat(), event=name, **values)


def test_readiness_and_fresh_rtp_are_different():
    rows = [event("subscribed"), event("accepted", kind="stream_start")]
    assert not tank.summarize(rows, True, NOW)["streaming"]
    rows.append(event("sent", elapsed=5, frames=101, packets=200, bytes=1000000))
    metrics = tank.summarize(rows, True, NOW + 1)
    assert metrics["streaming"] and metrics["mbps"] == 1.6
    assert not tank.summarize(rows, True, NOW + 8)["streaming"]
    assert not tank.summarize(rows, False, NOW)["streaming"]
    rows.append(event("accepted", kind="stream_stop"))
    assert not tank.summarize(rows, True, NOW)["streaming"]
    rows.append(event("offline"))
    assert not tank.summarize(rows, True, NOW)["online"]


@pytest.mark.parametrize("duration", ["-1", "9", "3601"])
def test_duration(duration):
    with pytest.raises(argparse.ArgumentTypeError):
        tank.bounded(10, 3600)(duration)


def test_other_run_and_duplicate(monkeypatch):
    monkeypatch.setattr(tank, "current", lambda: "a" * 32)
    monkeypatch.setattr(tank, "running", lambda: True)
    assert tank.launch(30) == ("a" * 32, False)
    with pytest.raises(tank.TankError) as err:
        tank.status("b" * 32)
    assert err.value.code == 4


@pytest.fixture
def workdir():
    with TemporaryDirectory(prefix="tank-test-") as directory:
        yield Path(directory)


def test_ignore_incomplete_log_line(workdir):
    path = workdir / "1.jsonl"
    path.write_text('{"event":"subscribed"}\n{"event":')
    assert list(tank.events(path)) == [{"event": "subscribed"}]


def test_inventory_rejects_repeated_sn(workdir, monkeypatch):
    monkeypatch.setattr(tank, "ROOT", workdir)
    (workdir / "inventory").write_text("a4b1000014c12345d201226\n" * 3)
    with pytest.raises(tank.TankError):
        tank.inventory()


def test_six_independent_publishers(monkeypatch, workdir):
    import json

    monkeypatch.setattr(tank, "RUNS", workdir)
    monkeypatch.setattr(tank, "running", lambda: True)
    monkeypatch.setattr(tank.time, "time", lambda: NOW)
    key = "b" * 32
    (workdir / "current").write_text(key)
    folder = workdir / key
    folder.mkdir()
    (folder / "meta.json").write_text(json.dumps({"mode": "both"}))
    rows = [event("subscribed")] + [
        event("sent", channel=c, elapsed=2, frames=41, packets=63, bytes=1000)
        for c in ("camera", "screen")
    ]
    for n in (1, 2, 3):
        (folder / f"{n}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    result = tank.status(key)
    assert (result["online"], result["streaming"], result["state"]) == (3, 6, "streaming")
    with (folder / "2.jsonl").open("a") as log:
        log.write(json.dumps(event("accepted", kind="stream_stop", channel="screen")) + "\n")
    assert tank.status(key)["streaming"] == 5
    with pytest.raises(tank.TankError):
        tank.launch(30, "camera")


def test_screen_limits(workdir, monkeypatch):
    monkeypatch.setattr(tank, "ROOT", workdir)
    monkeypatch.setattr(tank, "running", lambda: False)
    names = [f"a4b{1000014 + i}c12345d201226" for i in range(16)]
    (workdir / "inventory").write_text("\n".join(names[:15]))
    assert len(tank.inventory()) == 15
    (workdir / "inventory").write_text("\n".join(names))
    with pytest.raises(tank.TankError):
        tank.inventory()
    for mode, count in [("camera", 4), ("both", 4), ("screen", 16), ("screen", 0)]:
        with pytest.raises(tank.TankError):
            tank.launch(30, mode, count=count)
