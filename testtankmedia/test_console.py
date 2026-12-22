import asyncio
import json
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

from console_agent import ROOT, Console, DiagnosticLoopback
from desktop import Desktop
from loopback import broker


def fixture():
    client = Mock()
    client.publish.return_value.rc = 0
    client.subscribe.return_value = (0, 1)
    agent = Console("fixture", client)
    agent.connect(client, None, None, SimpleNamespace(is_failure=False), None)
    assert client.publish.call_args.args == ("dev/fixture/svc", "svc_online")
    assert client.publish.call_args.kwargs["retain"]
    return agent, client


def deliver(agent, command="uname", method=7001, sid=None, retained=False):
    request = {"id": str(uuid4()), "header": {"method_code": method}}
    sid = sid or str(uuid4())
    row = dict(
        session_id=sid,
        shell="linux",
        command_id="raw_cmd",
        command_line=command,
        ttl_sec=30,
        max_output_bytes=100,
    )
    for suffix in ("tsk", "rsp", "rsp", "tsk"):
        packet = SimpleNamespace(
            topic=f"srv/fixture/{suffix}", retain=retained, payload=json.dumps(request)
        )
        agent.message(None, None, packet)
        request["payload"] = {"dt": [row]}
    return sid


def output(client):
    return [
        json.loads(c.args[1])
        for c in client.publish.call_args_list
        if c.args[0] == "dev/fixture/out"
    ]


def test_replay_and_unknown():
    a, c = fixture()
    deliver(a, retained=True)
    deliver(a, method=7031)
    assert not output(c)
    deliver(a)
    (out,) = output(c)
    assert out["eof"] and out["exit_code"] == 0 and "Linux" in out["data"]
    deliver(a, "uname | other")
    assert output(c)[-1]["exit_code"] == 127


def test_cancel_is_owned():
    a, c = fixture()
    sid = deliver(a, "demo")
    deliver(a, method=7002)
    assert a.session == sid
    a.tick(a.next_tick)
    deliver(a, method=7002, sid=sid)
    assert a.session is None
    assert [r["seq"] for r in output(c)] == [1, 2, 3]
    assert output(c)[-1]["exit_code"] == 130


async def local_round_trip():
    # Isolated broker only, no terminal identity, certificates or cloud connection.
    agent = SimpleNamespace(
        sn="fixture",
        index=1,
        mode="screen",
        desktop=Desktop("fixture"),
        desktop_message=Mock(),
        publish=Mock(),
    )
    async with broker() as (port, password):
        local = DiagnosticLoopback(agent, port, password)

        async def until(suffix):
            async with asyncio.timeout(3):
                while True:
                    local.tick()
                    for call in agent.publish.call_args_list:
                        if call.args[0] == suffix:
                            return call.args
                    await asyncio.sleep(0.005)

        try:
            assert (await until("svc"))[1:3] == ("svc_online", True)
            corr = str(uuid4())
            req = {"id": corr, "header": {"method_code": 7001}}
            local.send(local.gateway, "srv/fixture/tsk", json.dumps(req), corr.encode())
            assert (await until("req"))[3] == corr.encode()
            req["payload"] = {
                "dt": [
                    dict(
                        session_id=str(uuid4()),
                        shell="linux",
                        command_id="raw_cmd",
                        command_line="help",
                        ttl_sec=30,
                        max_output_bytes=100,
                    )
                ]
            }
            local.send(local.gateway, "srv/fixture/rsp", json.dumps(req), corr.encode())
            assert ("status_code", "200") in (await until("res"))[4]
            row = (await until("out"))[1]
            assert row["exit_code"] == 0 and row["eof"] and "uptime" in row["data"]
            local.status(False)
            assert local.svc_offline
        finally:
            local.close()


def test_local_round_trip():
    if not (ROOT / ".local-mqtt").exists():
        from unittest import SkipTest

        raise SkipTest("requires Tank's private Mosquitto")
    asyncio.run(local_round_trip())


if __name__ == "__main__":
    test_local_round_trip()
