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
        samples = [],
        dispatch = [],
        outside = [],
        confirmed = new Set(),
        groups = new Map();
      let timer,
        failed = "",
        tick = 0,
        moves = 0,
        stopped = false;
      const finish = () => {
        stopped = true;
        clearInterval(timer);
        for (const c of clients) c.channel.close();
        for (const g of groups.values()) g.stop();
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
            samples.length +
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
      for (let i = 0; i < sessions.length; i += 5) {
        const portal = await import(script + "#" + i);
        groups.set(i, { portal, stop: portal.attachPortalSocket() });
      }
      await Promise.all(
        sessions.map(
          ({ device, lease }, i) =>
            new Promise((resolve, reject) => {
              const { portal } = groups.get(i - (i % 5));
              const channel = portal.openPortalChannel({
                channel: "control",
                device,
                lease,
              });
              clients.push({ device, lease, channel, portal });
              channel.onopen = () => opened.add(i);
              const timeout = setTimeout(() => {
                reject(Error("control hello timeout open=" + opened.size +
                  " hello=" + hello.size + " group=" + Math.floor(i / 5)));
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
                  msg.result !== "injected"
                )
                  return fail(msg.code || "invalid ACK");
                pending.delete(msg.client_ref);
                confirmed.add(device);
                const elapsed = performance.now() - entry.start;
                samples.push(elapsed);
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
            start: performance.now(),
          });
        } else moves++;
        c.channel.send(JSON.stringify(msg));
      }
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
                if (phase === 25 || phase === 26)
                  send(c, {
                    type: "key_event",
                    kind: phase === 25 ? "down" : "up",
                    vk: 37,
                  });
              }
              tick++;
            } catch {
              fail("send failed");
            }
          }, 120);
        }
        if (event === "finish") {
          clearInterval(timer);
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
        return {
          confirmed: confirmed.size,
          acks: samples.length,
          failed,
          moves,
          pending: pending.size,
          ...(percentiles(samples) ?? { p50: 0, p95: 0, p99: 0 }),
          paired: dispatch.length,
          dispatchMs: percentiles(dispatch),
          outsideMs: percentiles(outside),
        };
      };
      return { readyMs, opened: opened.size, hello: hello.size };
    },
    { script, sessions, idle },
  );
}
