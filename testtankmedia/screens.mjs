// Run from the operator's PC. Keep the existing browser and its cookies there.
import { showScreens } from "./preview.mjs";
import { exerciseInput } from "./input.mjs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
const { chromium } = createRequire(
  new URL("../MenuBuilder/frontend/package.json", import.meta.url),
)("playwright");
const env = process.env,
  count = Number(process.argv[2]),
  seconds = Number(process.argv[3]),
  workload = process.argv[4] ?? "low",
  idle = workload === "idle",
  control = workload === "control" || idle,
  profile =
    control || ["motion", "paced"].includes(workload) ? "default" : workload,
  visible = Number(process.argv[5] ?? 0),
  remoteCount = count - visible;
let preview, finalInput;
const ssh = [
  "-T",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=8",
  "-o",
  "ServerAliveInterval=10",
  "-F",
  env.TANK_SSH_CONFIG || join(homedir(), ".ssh", "testtankmedia.config"),
  "tank",
];
const log = (event, data = {}) =>
  console.log(
    JSON.stringify({ time: new Date().toISOString(), event, ...data }),
  );
class Failure extends Error {}
function check(value, msg) {
  if (!value) throw new Failure(msg);
}
async function tank(...args) {
  const p = spawn("ssh", ["-n", ...ssh, "~/tank", ...args, "--json"], {
    windowsHide: true,
    timeout: 60000,
  });
  let result = "";
  p.stdout.on("data", (s) => (result += s));
  p.stderr.resume();
  const [code] = await once(p, "close");
  check(
    !code ||
      (args[0] === "status" &&
        code === 1 &&
        JSON.parse(result).state === "failed"),
    "tank " + args[0],
  );
  return JSON.parse(result);
}
let aborted = false,
  receiver,
  run,
  page,
  origin,
  renewals = 0;
const leases = new Map();
function abort() {
  aborted = true;
  receiver?.stdin.end();
}
process.on("SIGINT", abort);
process.on("SIGTERM", abort);
async function request(id, path, method = "GET", body) {
  const result = await page.evaluate(
    async ({ origin, id, path, method, body }) => {
      if (location.origin !== origin) return { status: 0 };
      const res = await fetch("/api/v1/video/devices/" + id + "/" + path, {
        method,
        headers: {
          "X-Requested-With": "XMLHttpRequest",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(path === "stream/start" ? 45000 : 12000),
      });
      const data =
        res.status === 204 ? null : await res.json().catch(() => null);
      const code = data?.detail?.code ?? data?.detail;
      return {
        status: res.status,
        data: res.ok ? data : null,
        reason:
          !res.ok && typeof code === "string" && /^[a-z_]{2,48}$/.test(code)
            ? " " + code
            : "",
      };
    },
    { origin, id, path, method, body },
  );
  check(
    result.status >= 200 && result.status < 300,
    id +
      " " +
      path.split("/").slice(0, 2).join("/") +
      " HTTP " +
      result.status +
      (result.reason || ""),
  );
  return result.data;
}
async function pool(items, fn, limit = 3) {
  const queue = [...items],
    errors = [];
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (queue.length) {
        const item = queue.shift();
        try {
          await fn(item);
        } catch (e) {
          errors.push(e);
          if (fn === start) {
            queue.length = 0;
            abort();
          }
        }
      }
    }),
  );
  if (errors.length) throw errors[0];
}
const targets = [];
const source = control ? "disp:tank-primary" : "disp:l4rt2-primary";

async function waitForDesktop(id) {
  // A local SUBACK can precede ingestion of the retained CTL presence.
  for (const ms of [0, 400, 1000, 3000, 6000, 10000, 11000]) {
    if (ms) await delay(ms);
    check(!aborted, "cancelled");
    const { agent } = await request(id, "control/status");
    if (!agent?.online || agent.stale || !agent.desktop_available) continue;
    const d = agent.inventory?.displays?.find(
      (x) => (x.desktop_id || x.id) === source,
    );
    check(
      d &&
        d.name === "Tank Desktop " + (id - 1000013) &&
        d.policy === (control ? "input" : "view"),
      id + " unexpected display",
    );
    return;
  }
  throw new Failure(id + " desktop unavailable");
}
async function start(id) {
  check(!aborted, "cancelled");
  const t = Date.now();
  const lease = await request(id, "control/lease", "POST", {
    scope: "stream",
    ttl_sec: 60,
    channel: "desktop",
  });
  const l = { lease_id: lease?.lease_id };
  check(
    typeof l.lease_id === "string" && /^[\w-]+$/.test(l.lease_id),
    "invalid lease",
  );
  leases.set(id, l);
  const renew = () => {
    l.pending = (
      l.portal
        ? preview.evaluate((id) => window.tankRenew(id), id)
        : request(id, "control/keepalive", "POST", {
            lease_id: l.lease_id,
          })
    )
      .then(() => {
        renewals++;
        if (!l.done && !aborted)
          l.timer = setTimeout(renew, control ? 5000 : 10000);
      })
      .catch(() => {
        log("renew-failed", { id });
        abort();
      });
  };
  l.timer = setTimeout(renew, 4000 + (id % 5) * 1500);
  check(!aborted, "cancelled");
  const now = Date.now();
  l.started = true;
  const r = await request(id, "stream/start", "POST", {
    mode: "desktop",
    source_id: source,
    profile,
    lease_id: l.lease_id,
    codec_policy: "h264",
    browser_codecs: {
      h264: true,
      h265: false,
      checked_at_ms: now,
      valid_until_ms: now + 60000,
    },
  });
  const media = r?.media;
  check(
    media?.janus_ws === "/janus-ws" &&
      Number.isSafeInteger(media.mountpoint_id) &&
      media.sn?.startsWith("a4b" + id + "c") &&
      r.result === "started",
    id + " unexpected stream",
  );
  if (control) {
    check(r.stream_instance_id, "missing stream");
    const input = await request(id, "control/scope", "POST", {
      scope: "input",
      lease_id: l.lease_id,
      stream_instance_id: r.stream_instance_id,
    });
    check(
      input?.lease_id === l.lease_id && input.scope === "input",
      "exclusive input required",
    );
  }
  targets.push({
    device: id,
    mount: media.mountpoint_id,
    pin: media.pin ?? "",
  });
  log("started", { id, startMs: Date.now() - now, totalMs: Date.now() - t });
}
async function stop([id, l]) {
  l.done = true;
  clearTimeout(l.timer);
  await l.pending;
  try {
    if (l.started)
      await request(id, "stream/stop", "POST", {
        lease_id: l.lease_id,
        destroy_mountpoint: false,
      });
  } finally {
    await request(id, "control/lease/" + l.lease_id, "DELETE");
  }
}
async function receive() {
  check(!aborted && targets.length === count, "incomplete start");
  targets.sort((a, b) => a.device - b.device);
  check(new Set(targets.map((t) => t.mount)).size === count, "duplicate mount");
  if (visible)
    preview = await showScreens(
      page.context(),
      origin,
      targets.slice(0, visible),
      count,
      seconds,
    );
  check(!aborted, "cancelled");
  if (control) {
    const admission = await exerciseInput(
      preview,
      Array.from(leases, ([device, l]) => ({ device, lease: l.lease_id })),
      idle,
    );
    log("controlReady", admission);
    for (const l of leases.values()) l.portal = true;
  }
  async function* samples() {
    if (!remoteCount) {
      yield { event: "ready", viewers: [], ok: true };
      for (let left = seconds; left > 0; left -= 15) {
        await delay(Math.min(left, 15) * 1000);
        check(!aborted, "cancelled");
        yield { event: left <= 15 ? "finish" : "tick", viewers: [], ok: true };
      }
      return;
    }
    receiver = spawn("ssh", [...ssh, "~/testtankmedia/tank-receiver"], {
      windowsHide: true,
      timeout: (seconds + 45) * 1000,
    });
    const closed = once(receiver, "close");
    receiver.stderr.resume();
    receiver.stdin.on("error", abort);
    receiver.stdin.write(
      JSON.stringify({
        url: origin.replace(/^https:/, "wss:") + "/janus-ws",
        seconds,
        targets: targets.slice(visible),
      }) + "\n",
    );
    for await (const line of createInterface({ input: receiver.stdout })) {
      yield JSON.parse(line);
    }
    check((await closed)[0] === 0, "receiver exit");
  }
  let ok = false,
    baseline,
    previous,
    displayOk = true;
  for await (const msg of samples()) {
    const chrome = preview
      ? await preview.evaluate(
          ({ event, renewals }) => window.tankSample(event, renewals),
          { event: msg.event, renewals },
        )
      : [];
    log(msg.event, { viewers: msg.viewers, chrome, ok: msg.ok, renewals });
    if (visible) {
      check(
        chrome.every((s) => s?.framesDecoded > 0),
        "no decoded video",
      );
      if (previous)
        for (const [i, s] of chrome.entries()) {
          const delta = s.timestamp - previous[i].timestamp;
          if (
            delta > 5000 &&
            s.framesDecoded - previous[i].framesDecoded < delta * 0.013
          )
            displayOk = false;
        }
      previous = chrome;
    }
    if (control) {
      const metrics = await preview.evaluate(
        (event) => window.tankInput(event),
        msg.event,
      );
      log("input", metrics);
      if (msg.event === "finish") finalInput = metrics;
      check(
        !metrics.failed &&
          (msg.event !== "finish" ||
            (idle
              ? !metrics.acks && !metrics.moves
              : metrics.confirmed === count)),
        "input failed",
      );
    }
    if (msg.event === "ready") baseline = msg.viewers;
    if (
      msg.event === "finish" &&
      msg.ok &&
      baseline?.length === remoteCount &&
      msg.viewers.length === remoteCount
    ) {
      const rates = msg.viewers.map((v, i) => {
        const b = baseline[i];
        check(
          v.Device === b.Device && targets.some((t) => t.device === v.Device),
          "unknown viewer",
        );
        return {
          fps: (v.Frames - b.Frames) / seconds,
          startupGaps: b.Gaps,
          gaps: v.Gaps - b.Gaps,
          packets: v.Packets - b.Packets,
          bytes: v.Bytes - b.Bytes,
        };
      });
      const sum = (k) => rates.reduce((s, x) => s + x[k], 0);
      log("summary", {
        count: remoteCount,
        seconds,
        minFps: remoteCount ? Math.min(...rates.map((x) => x.fps)) : null,
        meanFps: remoteCount ? sum("fps") / remoteCount : null,
        packets: sum("packets"),
        startupGaps: sum("startupGaps"),
        gaps: sum("gaps"),
        totalGaps: sum("startupGaps") + sum("gaps"),
        mbps: (sum("bytes") * 8) / 1e6 / seconds,
      });
      ok = true;
    }
  }
  check(ok && !aborted, "receiver");
  check(displayOk, "Chrome decode below 13 fps");
}
async function main() {
  check(
    Number.isInteger(count) &&
      count >= 1 &&
      count <= 15 &&
      Number.isInteger(seconds) &&
      seconds >= 10 &&
      seconds <= 1800 &&
      Number.isInteger(visible) &&
      visible >= 0 &&
      visible <= 3 &&
      visible <= count &&
      ["low", "default", "motion", "paced", "control", "idle"].includes(
        workload,
      ) &&
      (!control || visible > 0),
    "usage: node screens.mjs count seconds [low|default|motion|paced|control|idle] [visible]",
  );
  origin = new URL(env.TANK_LOGIN_URL).origin;
  check(
    origin.startsWith("https://") && /^\d{1,5}$/.test(env.TANK_CDP_PORT),
    "portal or CDP",
  );
  const browser = await chromium.connectOverCDP(
    "http://127.0.0.1:" + env.TANK_CDP_PORT,
  );
  page = browser
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => p.url().startsWith(origin + "/"));
  check(
    page &&
      (await page.evaluate(async () => {
        const u = await (await fetch("/api/auth/me")).json();
        return (
          u.username === "testtankmedia" &&
          Number(u.org_id) === 1 &&
          u.role_id === 3
        );
      })),
    "test account required",
  );
  check(
    ["failed", "stopped"].includes((await tank("status")).state),
    "stand busy",
  );
  const group = await tank(
    "start",
    "--seconds",
    String(seconds + 150),
    "--mode",
    "screen",
    "--count",
    String(count),
    ...(workload === profile
      ? []
      : [
          "--motion",
          control ? "control" : workload === "motion" ? "burst" : workload,
        ]),
  );
  check(group.created && /^[a-f0-9]{32}$/.test(group.run_id), "not owner");
  run = group.run_id;
  try {
    const ids = group.devices.map((x) => x.device_id);
    check(
      ids.length === count && ids.every((x, i) => x === 1000014 + i),
      "unexpected inventory",
    );
    log("online", { count, profile, workload, visible, seconds });
    await pool(ids, waitForDesktop);
    await pool(ids, start);
    await receive();
  } finally {
    receiver?.stdin.end();
    try {
      if (control && preview) {
        for (const l of leases.values()) {
          l.done = true;
          clearTimeout(l.timer);
        }
        await Promise.allSettled([...leases.values()].map((l) => l.pending));
        await preview.evaluate(() => window.tankEndInput?.()).catch(() => {});
      }
      await Promise.allSettled([preview?.evaluate(() => window.tankStop())]);
      await pool(leases, stop);
    } finally {
      const end = await tank("stop", "--run-id", run);
      const senders = end.devices.filter(
        (s) => s.starts === 1 && s.stops === 1 && !s.rejected && s.offline,
      ).length;
      const inputCounts = control
        ? {
            received: end.devices.reduce((s, d) => s + (d.pointer_move || 0), 0),
            clicks: end.devices.reduce((s, d) => s + (d.mouse_click || 0), 0),
            keys: end.devices.reduce((s, d) => s + (d.key_event || 0), 0),
          }
        : {};
      log("cleanup", {
        state: end.state,
        leases: leases.size,
        renewals,
        online: end.online,
        senders,
        ...inputCounts,
      });
      if (targets.length === count && !aborted)
        check(senders === count, "incomplete sender lifecycle");
      check(
        end.state === "stopped" && !end.online && !end.streaming,
        "cleanup incomplete",
      );
      if (finalInput && !finalInput.failed)
        check(
          finalInput.clicks === inputCounts.clicks &&
            finalInput.keys === inputCounts.keys &&
            end.devices.every((d) => (d.key_event || 0) % 2 === 0),
          "input counts mismatch",
        );
    }
  }
  check(!aborted, "renewal or interrupt");
}
main()
  .then(() => process.exit(0))
  .catch((e) => {
    const reason =
      e instanceof Failure
        ? e.message
        : (e.message?.match(
            /control hello timeout(?: open=\d+ hello=\d+ group=\d+)?|control closed|renew unavailable|Session closed|Target closed/,
          )?.[0] ?? e.name);
    log("failed", { reason });
    process.exit(1);
  });
