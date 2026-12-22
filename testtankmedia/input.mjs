import { stripTypeScriptTypes } from "node:module";
import { readFile } from "node:fs/promises";

// Isolated preview tab, only after the runner verifies the Tank inventory and exclusive leases.
export async function exerciseInput(tab, sessions, idle) {
  const source = await readFile(
    new URL(
      "../MenuBuilder/frontend/src/utils/portalSocket.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const script =
    "data:text/javascript;base64," +
    Buffer.from(stripTypeScriptTypes(source, { mode: "transform" })).toString(
      "base64",
    );
  return tab.evaluate(
    async ({ script, sessions, idle }) => {
      const clients = [],
        opened = new Set(),
        hello = new Set(),
        pending = new Map(),
        clicks = [],
        keys = [],
        dispatch = [],
        outside = [],
        confirmed = new Set(),
        groups = [];
      // Portal limit is 16 channels. Reserve one concurrent renewal per control.
      const groupSize = 8;
      let timer,
        failed = "",
        tick = 0,
        moves = 0,
        stopped = false;
      const finish = () => {
        stopped = true;
        clearInterval(timer);
        for (const c of clients) c.channel.close();
        for (const g of groups) g.stop();
      };
      window.tankEndInput = finish;
      const label = document.createElement("b");
      document.querySelector("article").append(label);
      const paint = () => {
        label.textContent =
          failed ||
          "Эмуляция ввода · " +
            moves +
            " движений · " +
            (clicks.length + keys.length) +
            " подтверждений";
      };
      const fail = (reason) => {
        if (!stopped) {
          failed = reason;
          paint();
          finish();
        }
      };
      const start = performance.now();
      for (let i = 0; i < sessions.length; i += groupSize) {
        const portal = await import(script + "#" + i);
        groups.push({ portal, stop: portal.attachPortalSocket(), timing: {} });
      }
      await Promise.all(
        sessions.map(
          ({ device, lease }, i) =>
            new Promise((resolve, reject) => {
              const group = Math.floor(i / groupSize);
              const { portal, timing } = groups[group];
              const channel = portal.openPortalChannel({
                channel: "control",
                device,
                lease,
              });
              clients.push({ device, lease, channel, portal });
              channel.onopen = () => {
                opened.add(i);
                timing.openMs = Math.round(performance.now() - start);
              };
              const timeout = setTimeout(() => {
                reject(Error("control hello timeout open=" + opened.size +
                  " hello=" + hello.size + " group=" + group));
              }, 7000);
              channel.onclose = () => {
                clearTimeout(timeout);
                fail("closed");
                reject(Error("control closed"));
              };
              channel.onmessage = ({ data }) => {
                const msg = JSON.parse(data);
                if (msg.type === "hello" && msg.lease_id === lease) {
                  hello.add(i);
                  timing.helloMs = Math.round(performance.now() - start);
                  channel.send(JSON.stringify({ type: "input_heartbeat" }));
                  clearTimeout(timeout);
                  resolve();
                  return;
                }
                if (["error", "lease_revoked"].includes(msg.type))
                  return fail(msg.code || msg.type);
                if (!["click_result", "key_result"].includes(msg.type)) return;
                const entry = pending.get(msg.client_ref);
                if (
                  !entry ||
                  entry.device !== device ||
                  entry.reply !== msg.type ||
                  msg.result !== "injected"
                )
                  return fail(msg.code || "invalid ACK");
                pending.delete(msg.client_ref);
                confirmed.add(device);
                const elapsed = performance.now() - entry.start;
                (msg.type === "key_result" ? keys : clicks).push(elapsed);
                // Compare durations for the same ACK. Clock origins differ.
                if (Number.isSafeInteger(msg.latency_ms) && msg.latency_ms >= 0) {
                  dispatch.push(msg.latency_ms);
                  outside.push(elapsed - msg.latency_ms);
                }
                paint();
              };
            }),
        ),
      );
      const readyMs = Math.round(performance.now() - start);
      window.tankRenew = (device) => {
        const c = clients.find((c) => c.device === device);
        c.channel.send(JSON.stringify({ type: "input_heartbeat" }));
        const p = c.portal.renewPortalLease(device, c.lease);
        if (!p) throw Error("renew unavailable");
        return p;
      };
      function send(c, msg) {
        if (msg.type !== "pointer_move") {
          msg.client_ref = crypto.randomUUID();
          pending.set(msg.client_ref, {
            device: c.device,
            reply: msg.type === "key_event" ? "key_result" : "click_result",
            start: performance.now(),
          });
        } else moves++;
        c.channel.send(JSON.stringify(msg));
        if (msg.type === "key_event") c.keyDown = msg.kind === "down";
      }
      const arrow = (c, kind) => send(c, { type: "key_event", kind, vk: 37 });
      window.tankInput = async (event) => {
        if (event === "ready" && !idle && !timer && !failed) {
          timer = setInterval(() => {
            if (
              performance.now() -
                (pending.values().next().value?.start ?? Infinity) >
              6500
            )
              return fail("ACK timeout");
            try {
              for (const [i, c] of clients.entries()) {
                const phase = (tick + i * 3) % 40;
                const x = 1000 + ((tick * 521 + i * 2000) % 60000),
                  y = 16000 + i * 1000;
                if (phase < 20) send(c, { type: "pointer_move", x, y });
                if (phase === 20)
                  send(c, { type: "mouse_click", button: "left", x, y });
                if (phase === 25 || phase === 26) arrow(c, phase === 25 ? "down" : "up");
              }
              tick++;
            } catch {
              fail("send failed");
            }
          }, 120);
        }
        if (event === "finish") {
          clearInterval(timer);
          // A normal time limit may land between down and up. Never replay after a failure.
          for (const c of clients) {
            if (!failed && !stopped && c.keyDown) arrow(c, "up");
          }
          const until = performance.now() + 6500;
          while (pending.size && !failed && performance.now() < until)
            await new Promise((r) => setTimeout(r, 25));
          if (pending.size) fail("outstanding ACK");
        }
        const percentiles = (values) => {
          if (!values.length) return null;
          const sorted = values.slice().sort((a, b) => a - b);
          const pct = (q) => Math.round(sorted[Math.ceil(sorted.length * q) - 1]);
          return { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99) };
        };
        const samples = clicks.concat(keys);
        return {
          confirmed: confirmed.size,
          acks: samples.length,
          clicks: clicks.length,
          keys: keys.length,
          clickMs: percentiles(clicks),
          keyMs: percentiles(keys),
          failed,
          moves,
          pending: pending.size,
          ...(percentiles(samples) ?? { p50: 0, p95: 0, p99: 0 }),
          paired: dispatch.length,
          dispatchMs: percentiles(dispatch),
          outsideMs: percentiles(outside),
        };
      };
      return {
        readyMs, opened: opened.size, hello: hello.size,
        admission: groups.map((group) => group.timing),
      };
    },
    { script, sessions, idle },
  );
}
