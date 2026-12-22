"""One private loopback broker per terminal. Only the gateway talks to cloud MQTT."""

import asyncio
import json
import os
import secrets
import socket
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path

import paho.mqtt.client as mqtt
from paho.mqtt.enums import CallbackAPIVersion
from paho.mqtt.packettypes import PacketTypes
from paho.mqtt.properties import Properties

ROOT = Path(__file__).resolve().parent


@asynccontextmanager
async def broker():
    with tempfile.TemporaryDirectory() as tmp:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        base = ROOT / ".local-mqtt"
        env = dict(os.environ, LD_LIBRARY_PATH=str(base / "usr/lib/x86_64-linux-gnu"))
        password = secrets.token_urlsafe(32)
        passwd = Path(tmp) / "passwd"
        passwd.touch(mode=0o600, exist_ok=False)
        passwd.write_text("tank:" + password + "\n")
        encoder = await asyncio.create_subprocess_exec(
            str(base / "usr/bin/mosquitto_passwd"), "-U", str(passwd), env=env
        )
        if await encoder.wait():
            raise RuntimeError("local MQTT credentials")
        config = Path(tmp) / "broker.conf"
        config.write_text(
            f"listener {port} 127.0.0.1\nallow_anonymous false\n"
            "set_tcp_nodelay true\n"
            f"password_file {passwd}\npersistence false\nlog_type error\n"
        )
        proc = await asyncio.create_subprocess_exec(
            str(base / "usr/sbin/mosquitto"), "-c", str(config), env=env
        )
        try:
            async with asyncio.timeout(4):
                while True:
                    if proc.returncode is not None:
                        raise ConnectionError("local broker failed")
                    try:
                        _, writer = await asyncio.open_connection("127.0.0.1", port)
                    except OSError:
                        await asyncio.sleep(0.025)
                        continue
                    writer.close()
                    await writer.wait_closed()
                    break
            yield port, password
        finally:
            if proc.returncode is None:
                proc.terminate()
            await proc.wait()


class Loopback:
    def __init__(self, agent, port, password):
        self.agent = agent
        self.inbound = f"srv/{agent.sn}/ctl"
        self.outbound = f"dev/{agent.sn}/ctl"
        self.gateway = self.client("gateway", password, self.outbound, self.forward)
        self.desk = self.client("svc_desk", password, self.inbound, agent.desktop_message)
        self.desk.will_set(self.outbound, json.dumps(self.presence(False)), qos=1, retain=True)
        self.ready = set()
        self.gateway.connect("127.0.0.1", port)
        self.desk.connect("127.0.0.1", port)
        self.offline = None

    def client(self, name, password, topic, callback):
        c = mqtt.Client(CallbackAPIVersion.VERSION2, client_id=name, protocol=mqtt.MQTTv5)
        c.username_pw_set("tank", password)
        c.max_queued_messages_set(32)

        def connected(client, userdata, flags, reason, properties):
            if reason.is_failure or client.subscribe(topic, qos=1)[0] != mqtt.MQTT_ERR_SUCCESS:
                raise ConnectionError("local subscribe")
            if name == "svc_desk":
                self.status()

        def subscribed(client, userdata, mid, reasons, properties):
            if not reasons or reasons[0].value != 1:
                raise ConnectionError("local qos")
            self.ready.add(name)

        c.on_connect = connected
        c.on_subscribe = subscribed
        c.on_message = callback
        return c

    def presence(self, online):
        return self.agent.desktop.status(self.agent.index, self.agent.mode == "both", online)

    def status(self, online=True):
        self.send(self.desk, self.outbound, json.dumps(self.presence(online)), None, True)

    def send(self, client, topic, payload, corr, retain=False):
        props = Properties(PacketTypes.PUBLISH)
        if corr:
            props.CorrelationData = corr
        if (
            client.publish(topic, payload, qos=1, retain=retain, properties=props).rc
            != mqtt.MQTT_ERR_SUCCESS
        ):
            raise ConnectionError("local publish")

    def forward(self, client, userdata, p):
        msg = json.loads(p.payload)
        presence = msg["type"] == "presence"
        result = self.agent.publish(
            "ctl", msg, presence, getattr(p.properties, "CorrelationData", None)
        )
        if presence and msg["status"] == "offline":
            self.offline = result

    def tick(self):
        for c in (self.desk, self.gateway):
            if c.loop(timeout=0) != mqtt.MQTT_ERR_SUCCESS:
                raise ConnectionError("local MQTT disconnected")

    def close(self):
        self.desk.disconnect()
        self.gateway.disconnect()
