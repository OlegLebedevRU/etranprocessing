"""Run one emulated main_app. Media needs both --arm and a valid IoT lease."""

import argparse
import asyncio
import contextlib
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
from desktop import DISPLAY_PROFILES, Desktop
from loopback import Loopback, broker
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
    def __init__(
        self,
        index: int,
        sn: str,
        host: str,
        arm: bool,
        mode: str = "camera",
        camera_profile: str = "default",
        motion: str | None = None,
    ):
        self.index = index
        self.host = host
        self.sn = sn
        self.arm = arm
        self.online = False
        self.done = False
        self.subscribed = False
        self.mode = mode
        self.desktop = Desktop(sn, control=motion == "control")
        self.local: Loopback | None = None
        self.paths = {}
        if mode != "screen":
            prefix = "cam-low" if camera_profile == "low" else "cam"
            self.paths["camera"] = ROOT / f"{prefix}{index}.h264"
        if mode != "camera":
            for profile in DISPLAY_PROFILES:
                prefix = "screen-low" if profile == "low" else "screen"
                self.paths[profile] = ROOT / f"{prefix}{1 + (index - 1) % 3}.h264"
        self.motion = motion
        if motion:
            require(mode == "screen")
            self.paths["default"] = ROOT / "screen-motion.h264"
        self.frames = {}
        self.ctx = tls(ROOT / "identity" / sn)
        self.camera = Camera(index, sn, camera_profile)
        self.streams: dict[str, asyncio.Task] = {}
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
        self.desktop.stop()

    def status(self):
        if self.local:
            self.local.status()
            return
        self.publish(
            "ctl", presence(self.index, self.camera.active.get("stream_instance_id")), True
        )

    def snapshot(self):
        number = int(time.time())
        corr = str(uuid4())
        self.publish(
            "evt",
            gauge(self.index, number, self.camera.boot, self.camera.profile),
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
        stage = "envelope"
        channel = "camera"
        try:
            require(
                packet.qos in (0, 1)
                and not packet.retain
                and len(packet.payload) <= 4096
                and packet.topic == f"srv/{self.sn}/ctl"
            )
            stage = "correlation"
            corr = getattr(packet.properties, "CorrelationData", None)
            if not isinstance(corr, bytes) or len(corr) != 36:
                raise ValueError("invalid correlation")
            stage = "decode"
            m = json.loads(packet.payload, object_pairs_hook=unique)
            synthetic = self.desktop.control and m.get("type") in (
                "pointer_move",
                "mouse_click",
                "key_event",
            )
            require(packet.qos == 1 or synthetic)
            if m.get("v") == 2 or synthetic:
                channel = "screen"
                stage = "loopback"
                require(self.local is not None)
                assert self.local
                self.local.send(self.local.gateway, self.local.inbound, packet.payload, corr)
                return
            stage = "camera"
            require(self.mode != "screen")
            response = self.camera.receive(m, corr, millis())
        except ValueError, TypeError, KeyError, AttributeError, RecursionError:
            self.log(
                "rejected",
                channel=channel,
                reason=stage,
                qos=packet.qos,
                retained=bool(packet.retain),
                size=len(packet.payload),
                correlation_size=len(getattr(packet.properties, "CorrelationData", b"")),
            )
            return
        self.log("accepted", kind=m["type"], channel="camera")
        self.sync_stream("camera", self.camera)
        if response:
            self.publish("ctl", response, corr=response.get("enrollment_id", "").encode() or corr)
        if not self.local and m["type"] in ("stream_start", "stream_stop"):
            self.status()

    def desktop_message(self, client, userdata, p):
        assert self.local
        try:
            require(
                self.arm
                and self.online
                and not self.done
                and p.qos == 1
                and not p.retain
                and p.topic == self.local.inbound
            )
            m = json.loads(p.payload, object_pairs_hook=unique)
            corr = p.properties.CorrelationData
            response = self.desktop.receive(m, corr, millis())
        except ValueError, TypeError, KeyError, AttributeError, RecursionError:
            self.log("rejected", channel="screen")
            return
        self.log("accepted", kind=m["type"], channel="screen")
        self.sync_stream("screen", self.desktop)
        if response:
            self.local.send(client, self.local.outbound, json.dumps(response), corr)
        if self.desktop.control and m["type"] in ("stream_start", "stream_stop"):
            self.local.status()

    def sync_stream(self, name, source):
        task = self.streams.get(name)
        if task and task.done():
            self.streams.pop(name)
            try:
                task.result()
            except (OSError, TimeoutError) as err:
                self.log("transport_error", channel=name, reason=type(err).__name__)
                source.stop()
            task = None
        if not source.active and task:
            task.cancel()
            self.streams.pop(name)
        if source.active and not task:
            current = source.active
            clip = current["descriptor"]["profile_id"] if name == "screen" else name

            if clip not in self.frames:
                for key in DISPLAY_PROFILES:
                    self.frames.pop(key, None)
                self.frames[clip] = read_clip(
                    self.paths[clip],
                    phase=2 * (self.index - 1) if self.motion and clip == "default" else 0,
                )

            def permitted():
                return (
                    self.arm
                    and self.online
                    and not self.done
                    and source.active is current
                    and millis() < source.deadline
                )

            def report(event, **values):
                self.log(event, channel=name, **values)

            self.streams[name] = asyncio.create_task(
                forward(
                    self.host,
                    self.ctx,
                    self.sn,
                    self.frames[clip],
                    permitted,
                    report,
                    desktop=name == "screen",
                    exclusive=self.desktop.control,
                    paced=self.motion == "paced",
                )
            )

    def tick_streams(self, now):
        for name, source in (("camera", self.camera), ("screen", self.desktop)):
            if name == self.mode or self.mode == "both":
                active = bool(source.active)
                source.expire(now)
                if active and not source.active:
                    self.log("expired", channel=name)
                self.sync_stream(name, source)

    def halt(self):
        self.done = True

    async def run(self, seconds: int):
        if self.mode == "camera":
            await self.serve(seconds)
            return
        async with broker() as (port, password):
            self.local = Loopback(self, port, password)
            try:
                await self.serve(seconds)
            finally:
                self.local.close()

    async def serve(self, seconds):
        end = millis() + seconds * 1000
        self.client.connect(self.host, 8883, keepalive=30)
        next_status = millis() + 30000 if self.local else 0
        next_gauge = 0
        handshake = millis() + 10000
        loop = asyncio.get_running_loop()
        wake = asyncio.Event()
        readers: list[int] = []
        clients = [self.client]
        if self.local:
            clients.extend((self.local.desk, self.local.gateway))
        try:
            while not self.done and millis() < end:
                wake.clear()
                if self.client.loop(timeout=0) != mqtt.MQTT_ERR_SUCCESS:
                    raise ConnectionError("MQTT disconnected")
                now = millis()
                if not self.subscribed and now > handshake:
                    raise TimeoutError("MQTT handshake")
                if self.online and self.local:
                    self.local.tick()
                if (
                    self.online
                    and self.subscribed
                    and (not self.local or len(self.local.ready) == 2)
                ):
                    self.tick_streams(now)
                    if now >= next_status:
                        self.status()
                        next_status = now + (30000 if self.local else 20000)
                    if self.mode != "screen" and now >= next_gauge:
                        self.snapshot()
                        next_gauge = now + 10000
                if not self.online:
                    await asyncio.sleep(0.01)
                    continue
                if not readers:
                    for client in clients:
                        sock = client.socket()
                        if not sock:
                            raise ConnectionError("MQTT socket unavailable")
                        fd = sock.fileno()
                        loop.add_reader(fd, wake.set)
                        readers.append(fd)
                # Paho can queue PUBACK and a response inside the read callback.
                for client in clients:
                    if client.want_write() and client.loop_write() != mqtt.MQTT_ERR_SUCCESS:
                        raise ConnectionError("MQTT write failed")
                # Stream expiry and keepalive still advance when all sockets are idle.
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(wake.wait(), 0.1)
            if not self.subscribed or not self.online:
                raise ConnectionError("session unavailable")
        finally:
            for fd in readers:
                loop.remove_reader(fd)
            self.done = True
            self.camera.stop()
            self.desktop.stop()
            for task in self.streams.values():
                task.cancel()
            await asyncio.gather(*self.streams.values(), return_exceptions=True)
            if self.online:
                if self.local:
                    self.local.status(False)
                    until = millis() + 2000
                    while self.local.offline is None and millis() < until:
                        self.local.tick()
                        self.client.loop(timeout=0.005)
                    ctl = self.local.offline
                else:
                    ctl = self.publish("ctl", presence(self.index, None, False), True)
                offline = self.publish("app", "app_offline", True)
                until = millis() + 3000
                while millis() < until and not (
                    offline.is_published() and ctl and ctl.is_published()
                ):
                    if self.client.loop(timeout=0.05) != mqtt.MQTT_ERR_SUCCESS:
                        break
                if not offline.is_published() or not ctl or not ctl.is_published():
                    raise ConnectionError("offline PUBACK missing")
                self.client.disconnect()
                self.log("offline")


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("index", type=int, choices=range(1, 16))
    parser.add_argument("--arm", action="store_true")
    parser.add_argument("--seconds", type=int, default=10)
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--mode", choices=("camera", "screen", "both"), default="camera")
    parser.add_argument("--camera-profile", choices=("default", "low"), default="default")
    parser.add_argument("--motion", choices=("burst", "paced", "control"))
    args = parser.parse_args()
    require(args.index <= 3 or args.mode == "screen")
    require(not args.motion or args.mode == "screen")
    require(5 <= args.seconds <= 3600)
    sn = (ROOT / "inventory").read_text().splitlines()[args.index - 1]
    require(sn.isalnum() and sn.isascii())
    agent = Agent(
        args.index,
        sn,
        os.environ["CAMERA_HOST"],
        args.arm,
        args.mode,
        args.camera_profile,
        args.motion,
    )
    if args.offline:
        agent.log("loaded", frames={k: len(read_clip(v)) for k, v in agent.paths.items()})
        return
    for sig in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(sig, agent.halt)
    await agent.run(args.seconds)


if __name__ == "__main__":
    asyncio.run(main())
