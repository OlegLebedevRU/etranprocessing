"""Bounded extra_service for Tank slot 1. No command shell or remote input."""

import argparse
import asyncio
import json
import platform
import signal
import time
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import paho.mqtt.client as mqtt
from agent import Agent, unique
from control import require
from loopback import Loopback, broker
from paho.mqtt.enums import CallbackAPIVersion
from paho.mqtt.packettypes import PacketTypes
from paho.mqtt.properties import Properties
from tank import ROOT, inventory


def diagnostic(command):
    match command:
        case "help":
            return "help  uname  uptime  demo"
        case "uname":
            return f"Linux {platform.release()} {platform.machine()}"
        case "uptime":
            return f"{int(float(Path('/proc/uptime').read_text().split()[0]))} seconds"
        case "demo":
            return "10 second demo"
        case _:
            return None


class Console:
    def __init__(self, sn, client):
        self.sn = sn
        self.client = client
        self.pending = {}
        self.done = set()
        self.session = None
        self.deadline = self.next_tick = 0
        self.seq = self.remaining = 0
        self.online = False

    def send(self, suffix, body, corr=None, status=None):
        props: Any = Properties(PacketTypes.PUBLISH)
        if corr:
            props.CorrelationData = corr.encode()
            headers = [("correlationData", corr)]
            if status:
                headers += [
                    ("status_code", str(status)),
                    ("result_uid", str(uuid4())),
                    ("ext_id", "0"),
                ]
            props.UserProperty = headers
        msg = self.client.publish(
            f"dev/{self.sn}/{suffix}",
            body if isinstance(body, str) else json.dumps(body),
            qos=0 if suffix == "req" else 1,
            retain=suffix == "svc",
            properties=props,
        )
        if msg.rc != mqtt.MQTT_ERR_SUCCESS:
            raise ConnectionError("publish failed")
        return msg

    def connect(self, client, userdata, flags, reason, properties):
        if reason.is_failure:
            raise ConnectionError("CONNACK failed")
        self.online = True
        self.send("svc", "svc_online")
        rc, _ = client.subscribe([(f"srv/{self.sn}/{t}", 1) for t in ("tsk", "rsp")])
        if rc != mqtt.MQTT_ERR_SUCCESS:
            raise ConnectionError("subscribe failed")

    def output(self, data="", code=None):
        if not self.session:
            return
        self.seq += 1
        truncated = len(data) > self.remaining
        data = data[: self.remaining]
        self.remaining -= len(data)
        if truncated:
            code = 1
        self.send(
            "out",
            dict(
                v=1,
                session_id=self.session,
                seq=self.seq,
                kind="stdout" if data else "status",
                stream="stdout",
                encoding="utf-8",
                data=data,
                eof=code is not None,
                exit_code=code,
                truncated=truncated,
            ),
        )
        if code is not None:
            self.session = None

    def tick(self, now):
        if not self.session:
            return
        if now >= self.deadline:
            self.output(code=124 if self.short else 0)
        elif now >= self.next_tick:
            self.output(f"tick {self.seq}\n")
            self.next_tick = now + 0.5

    def message(self, client, userdata, packet):
        try:
            require(not packet.retain and len(packet.payload) <= 16384)
            msg = json.loads(packet.payload, object_pairs_hook=unique)
            corr = str(UUID(msg["id"]))
            method = int(msg["header"]["method_code"])
            if method not in (7001, 7002, 7003) or corr in self.done:
                return
            now = time.monotonic()
            if packet.topic == f"srv/{self.sn}/tsk":
                self.pending = {k: v for k, v in self.pending.items() if v[1] > now}
                if corr in self.pending or len(self.pending) >= 16 or len(self.done) >= 512:
                    return
                if method == 7003 and msg.get("payload_required") is False:
                    self.ack(corr, 200)
                    return
                self.pending[corr] = (method, now + 10)
                self.send("req", {"correlationData": corr}, corr)
                return
            require(packet.topic == f"srv/{self.sn}/rsp")
            expected, expiry = self.pending.pop(corr)
            require(expected == method and now <= expiry)
            if method == 7003:
                self.ack(corr, 200)
                return
            (row,) = msg["payload"]["dt"]
            sid = str(UUID(row["session_id"]))
            if method == 7002:
                if sid != self.session:
                    self.ack(corr, 404)
                    return
                self.ack(corr, 200)
                self.output(code=130)
                return
            if self.session:
                self.ack(corr, 409)
                return
            require(row.get("shell") == "linux" and row.get("command_id") == "raw_cmd")
            text = row["command_line"].strip()
            result = diagnostic(text)
            ttl = int(row["ttl_sec"])
            limit = int(row["max_output_bytes"])
            require(ttl > 0 and limit > 0)
            self.ack(corr, 200)
            self.remaining = min(limit, 4096)
            self.seq = 0
            self.session = sid
            self.short = ttl < 10
            self.deadline = now + min(ttl, 10)
            self.next_tick = now + 0.5
            if result is None:
                self.output("Unknown diagnostic. Try help.\n", 127)
            else:
                self.output(f"tank> {text}\n{result}\n", None if text == "demo" else 0)
        except ValueError, TypeError, KeyError, AttributeError, RecursionError, OverflowError:
            print("invalid diagnostic envelope", flush=True)

    def ack(self, corr, status):
        self.done.add(corr)
        self.send(
            "res",
            {
                "correlationData": corr,
                "status_code": status,
                "status": "accepted" if status == 200 else "rejected",
            },
            corr,
            status,
        )


class DiagnosticLoopback(Loopback):
    """Use one certificate-bound uplink for the local desk and extra_service."""

    def __init__(self, agent, port, password):
        super().__init__(agent, port, password)
        self.port = port
        self.started = False
        self.svc_offline = False
        self.extra = mqtt.Client(
            CallbackAPIVersion.VERSION2, client_id="extra_service", protocol=mqtt.MQTTv5
        )
        self.extra.username_pw_set("tank", password)
        self.extra.max_queued_messages_set(32)
        self.console = Console(agent.sn, self.extra)
        self.extra.on_connect = self.console.connect
        self.extra.on_message = self.console.message
        self.extra.will_set(f"dev/{agent.sn}/svc", "svc_offline", qos=1, retain=True)

    def client(self, name, password, topic, callback):
        if name == "gateway":
            topic = [(topic, 1)] + [
                (f"dev/{self.agent.sn}/{s}", 1) for s in ("svc", "req", "res", "out")
            ]
        return super().client(name, password, topic, callback)

    def forward(self, client, userdata, p):
        if p.topic == self.outbound:
            return super().forward(client, userdata, p)
        suffix = p.topic.split("/")[-1]
        require(suffix in ("svc", "req", "res", "out"))
        data = p.payload.decode() if suffix == "svc" else json.loads(p.payload)
        self.agent.publish(
            suffix,
            data,
            suffix == "svc",
            getattr(p.properties, "CorrelationData", None),
            getattr(p.properties, "UserProperty", None),
        )
        if suffix == "svc" and data == "svc_offline":
            self.svc_offline = True

    def tick(self):
        super().tick()
        if not self.started and "gateway" in self.ready:
            self.extra.connect("127.0.0.1", self.port, keepalive=30)
            self.started = True
        if self.started:
            if self.extra.loop(timeout=0) != mqtt.MQTT_ERR_SUCCESS:
                raise ConnectionError("local diagnostics disconnected")
            self.console.tick(time.monotonic())

    def status(self, online=True):
        if not online and self.console.online:
            self.console.output(code=130)
            self.console.send("svc", "svc_offline")
            deadline = time.monotonic() + 1
            while not self.svc_offline and time.monotonic() < deadline:
                self.tick()
                time.sleep(0.005)
            if not self.svc_offline:
                self.agent.publish("svc", "svc_offline", True)
        super().status(online)

    def close(self):
        self.extra.disconnect()
        super().close()


class DiagnosticAgent(Agent):
    def connected(self, client, userdata, flags, reason, properties):
        super().connected(client, userdata, flags, reason, properties)
        if (
            client.subscribe([(f"srv/{self.sn}/{s}", 1) for s in ("tsk", "rsp")])[0]
            != mqtt.MQTT_ERR_SUCCESS
        ):
            raise ConnectionError("cloud diagnostic subscription failed")

    def subscribed_ok(self, client, userdata, mid, reasons, properties):
        if len(reasons) == 2:
            if any(r.is_failure for r in reasons):
                raise ConnectionError("diagnostic subscription denied")
            return
        super().subscribed_ok(client, userdata, mid, reasons, properties)

    def message(self, client, userdata, packet):
        if packet.topic in (f"srv/{self.sn}/tsk", f"srv/{self.sn}/rsp"):
            if self.local and not self.done and not packet.retain and len(packet.payload) <= 16384:
                self.local.send(
                    self.local.gateway,
                    packet.topic,
                    packet.payload,
                    getattr(packet.properties, "CorrelationData", None),
                )
            return
        super().message(client, userdata, packet)

    async def run(self, seconds: int):
        async with broker() as (port, password):
            self.local = DiagnosticLoopback(self, port, password)
            try:
                await self.serve(seconds)
            finally:
                self.local.close()


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--seconds", required=True, type=int, choices=range(5, 601), metavar="5..600"
    )
    seconds = parser.parse_args().seconds
    agent = DiagnosticAgent(
        1, inventory()[0], (ROOT / "camera-host").read_text().strip(), True, mode="screen"
    )
    for sig in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(sig, agent.halt)
    await agent.run(seconds)


if __name__ == "__main__":
    import fcntl

    with (ROOT / ".running").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        asyncio.run(main())
