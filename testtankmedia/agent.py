"""Run one emulated main_app. Media needs both --arm and a valid IoT lease."""

import argparse
import asyncio
import json
import os
import signal
import ssl
import time
from pathlib import Path
from typing import Any
from uuid import uuid4

import paho.mqtt.client as mqtt
from control import Camera, gauge, now_iso, presence, require
from media import forward, read_clip
from paho.mqtt.enums import CallbackAPIVersion
from paho.mqtt.packettypes import PacketTypes
from paho.mqtt.properties import Properties

ROOT = Path(__file__).resolve().parent


def millis():
    return time.monotonic_ns() // 1000000


def unique(items):
    result = dict(items)
    require(len(items) == len(result))
    return result


def tls(directory: Path):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_verify_locations(cafile=str(directory / "issuer.pem"))
    ctx.load_cert_chain(str(directory / "chain.pem"), str(directory / "device.key"))
    return ctx


class Agent:
    def __init__(self, index: int, sn: str, host: str, arm: bool):
        self.index = index
        self.host = host
        self.sn = sn
        self.arm = arm
        self.online = False
        self.done = False
        self.subscribed = False
        self.frames = read_clip(ROOT / f"cam{index}.h264")
        self.ctx = tls(ROOT / "identity" / sn)
        self.camera = Camera(index, sn)
        self.stream: asyncio.Task | None = None
        self.client = mqtt.Client(CallbackAPIVersion.VERSION2, client_id=sn, protocol=mqtt.MQTTv5)
        self.client.max_queued_messages_set(32)
        self.client.tls_set_context(self.ctx)
        self.client.will_set(f"dev/{sn}/app", "app_offline", qos=1, retain=True)
        self.client.on_connect = self.connected
        self.client.on_subscribe = self.subscribed_ok
        self.client.on_message = self.message
        self.client.on_disconnect = self.disconnected

    def log(self, event, **values):
        print(
            json.dumps(dict(time=now_iso(), camera=self.index, event=event, **values)), flush=True
        )

    def publish(self, topic, body, retain=False, corr=None, headers=None):
        p: Any = Properties(PacketTypes.PUBLISH)
        if corr:
            p.CorrelationData = corr
        if headers:
            p.UserProperty = headers
        payload = body if isinstance(body, str) else json.dumps(body, separators=(",", ":"))
        result = self.client.publish(
            f"dev/{self.sn}/{topic}", payload, qos=1, retain=retain, properties=p
        )
        if result.rc != mqtt.MQTT_ERR_SUCCESS:
            raise ConnectionError("MQTT send failed")
        return result

    def connected(self, client, userdata, flags, reason, properties):
        if reason.is_failure:
            raise ConnectionError(str(reason))
        self.online = True
        self.publish("app", "app_online", True)
        rc, _ = client.subscribe(f"srv/{self.sn}/ctl", qos=1)
        if rc != mqtt.MQTT_ERR_SUCCESS:
            raise ConnectionError("MQTT subscribe failed")

    def subscribed_ok(self, client, userdata, mid, reasons, properties):
        if not reasons or reasons[0].value != 1:
            raise ConnectionError("CTL QoS1 denied")
        self.subscribed = True
        self.log("subscribed", armed=self.arm)

    def disconnected(self, *args):
        self.online = False
        self.done = True
        self.camera.stop()

    def status(self):
        self.publish(
            "ctl", presence(self.index, self.camera.active.get("stream_instance_id")), True
        )

    def snapshot(self):
        number = int(time.time())
        corr = str(uuid4())
        self.publish(
            "evt",
            gauge(self.index, number),
            corr=corr.encode(),
            headers=[
                ("dev_event_id", str(number)),
                ("event_type_code", "84"),
                ("dev_timestamp", str(number)),
                ("correlation_id", corr),
            ],
        )

    def message(self, client, userdata, packet):
        if not self.arm or self.done or not self.subscribed:
            return
        try:
            require(
                packet.qos == 1
                and not packet.retain
                and len(packet.payload) <= 4096
                and packet.topic == f"srv/{self.sn}/ctl"
            )
            corr = getattr(packet.properties, "CorrelationData", None)
            if not isinstance(corr, bytes) or len(corr) != 36:
                raise ValueError("invalid correlation")
            m = json.loads(packet.payload, object_pairs_hook=unique)
            response = self.camera.receive(m, corr, millis())
        except ValueError, TypeError, KeyError, AttributeError, RecursionError:
            self.log("rejected")
            return
        self.log("accepted", kind=m["type"])
        if response:
            self.publish("ctl", response, corr=corr)
        if m["type"] in ("stream_start", "stream_stop"):
            self.status()
        self.sync_stream()

    def sync_stream(self):
        if self.stream is not None and self.stream.done():
            self.stream.result()
            self.stream = None
        if not self.camera.active and self.stream is not None:
            self.stream.cancel()
            self.stream = None
        if self.camera.active and self.stream is None:
            current = self.camera.active

            def permitted():
                return (
                    self.arm
                    and self.online
                    and not self.done
                    and self.camera.active is current
                    and millis() < self.camera.deadline
                )

            self.stream = asyncio.create_task(
                forward(self.host, self.ctx, self.sn, self.frames, permitted, self.log)
            )

    def halt(self):
        self.done = True

    async def run(self, seconds: int):
        end = millis() + seconds * 1000
        self.client.connect(self.host, 8883, keepalive=30)
        next_status = next_gauge = next_hello = 0
        handshake = millis() + 10000
        try:
            while not self.done and millis() < end:
                if self.client.loop(timeout=0) != mqtt.MQTT_ERR_SUCCESS:
                    raise ConnectionError("MQTT disconnected")
                now = millis()
                if not self.subscribed and now > handshake:
                    raise TimeoutError("MQTT handshake")
                if self.online and self.subscribed:
                    active = bool(self.camera.active)
                    self.camera.expire(now)
                    self.sync_stream()
                    if now >= next_status or active != bool(self.camera.active):
                        self.status()
                        next_status = now + 20000
                    if now >= next_gauge:
                        self.snapshot()
                        next_gauge = now + 10000
                    if (
                        self.arm
                        and now >= next_hello
                        and not self.camera.active
                        and not self.camera.ready
                    ):
                        hello = self.camera.hello(now)
                        self.publish("ctl", hello, corr=hello["enrollment_id"].encode())
                        next_hello = now + 6000
                await asyncio.sleep(0.01)
            if not self.subscribed or not self.online:
                raise ConnectionError("session unavailable")
        finally:
            self.done = True
            self.camera.stop()
            if self.stream:
                self.stream.cancel()
                await asyncio.gather(self.stream, return_exceptions=True)
            if self.online:
                ctl = self.publish("ctl", presence(self.index, None, False), True)
                offline = self.publish("app", "app_offline", True)
                until = millis() + 3000
                while millis() < until and not (offline.is_published() and ctl.is_published()):
                    if self.client.loop(timeout=0.05) != mqtt.MQTT_ERR_SUCCESS:
                        break
                if not offline.is_published() or not ctl.is_published():
                    raise ConnectionError("offline PUBACK missing")
                self.client.disconnect()
                self.log("offline")


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("index", type=int, choices=(1, 2, 3))
    parser.add_argument("--arm", action="store_true")
    parser.add_argument("--seconds", type=int, default=10)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    require(5 <= args.seconds <= 3600)
    sn = (ROOT / "inventory").read_text().splitlines()[args.index - 1]
    require(sn.isalnum() and sn.isascii())
    agent = Agent(args.index, sn, os.environ["CAMERA_HOST"], args.arm)
    if args.offline:
        agent.log("loaded", frames=len(agent.frames))
        return
    for sig in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(sig, agent.halt)
    await agent.run(args.seconds)


if __name__ == "__main__":
    asyncio.run(main())
