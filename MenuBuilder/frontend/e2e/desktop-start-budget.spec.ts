import { expect, test, type Page } from "@playwright/test";

// Run the real page lifecycle against deferred HTTP and a signaling-only Janus.
// No producer, external WebSocket, or device is contacted.
async function portal(page: Page, probe?: { viewers: number; step: number }) {
  const posts: { path: string; body: any }[] = [];
  const releases: string[] = [];
  let completeLease: (() => void) | undefined;
  let completeStart: (() => void) | undefined;
  let signaling = 0;
  let openings = 0;
  await page.clock.install();
  await page.routeWebSocket("**/janus-ws", socket => {
    openings++;
    socket.onMessage(raw => {
      const message = JSON.parse(String(raw));
      if (message.janus === "message") signaling++;
      socket.send(JSON.stringify({ janus: "success", transaction: message.transaction,
        ...(message.body?.request === "info" && probe ? { plugindata: { data: { info: { id: 1, viewers: probe.viewers } } } } : {}),
        data: { id: message.janus === "create" ? 1 : 2 } }));
    });
  });
  await page.route("**/api/**", async route => {
    const request = route.request();
    if (request.method() === "DELETE") releases.push(new URL(request.url()).pathname);
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST") posts.push({ path, body: request.postData() ? request.postDataJSON() : null });
    let data: any = {};
    if (path === "/api/auth/me") data = { username: "fixture", org_id: 1, role_id: 3,
      role: "user", site_mode: "classic", permissions: ["video:view"], timezone: "UTC" };
    if (path.includes("/internal/v1/devices")) data = { items: [{ device_id: 773, sn: "fixture-773",
      connection: { last_checked_result: true }, device_tags: [{ tag: "sys", value: "windows" }] }], pages: 1, total: 1, stats: {} };
    if (path === "/api/settings/terminals") data = { items: [{ id: 1, device_id: 773, sn: "fixture-773", is_active: true }], total_count: 1 };
    if (path.endsWith("/inventory")) data = { displays: [{ id: "display:fixture", name: "Fixture display", width: 1920, height: 1080, is_primary: true, policy: "input" }, { id: "display:second", name: "Second display", policy: "view" }], cameras: [] };
    if (path.endsWith("/control/status")) data = { agent: { online: true, desktop_available: true }, lease: { active: false } };
    if (path.endsWith("/control/scope")) data = { ...request.postDataJSON(), keepalive_sec: 15 };
    if (path.endsWith("/control/lease") && request.method() === "POST") {
      await new Promise<void>(resolve => { completeLease = resolve; });
      data = { lease_id: "11111111-1111-4111-8111-111111111111", keepalive_sec: 10 };
    }
    if (path.endsWith("/stream/start")) {
      await new Promise<void>(resolve => { completeStart = resolve; });
      data = { stream_instance_id: "fixture-stream", state: "running", media: { janus_ws: "/janus-ws", mountpoint_id: 1 } };
    }
    if (probe && path.endsWith("/stream/quality")) {
      if (request.method() === "POST") probe.step = request.postDataJSON().raster_step;
      data = { available: true, transport_available: true, transport_pressure: false,
        generation: 1, report_age_ms: 0, status: "nominal", raster_available: true, raster_step: probe.step,
        initial_width: 1920, initial_height: 1080, applied_kbps: 2000, ceiling_kbps: 2000 };
    }
    await route.fulfill({ json: data });
  });
  await page.goto("/video?device_id=773");
  await expect(page.getByRole("button", { name: /Fixture display/ })).toBeEnabled();
  expect(posts).toHaveLength(0);
  expect(openings).toBe(0);
  return { posts, releases, openings: () => openings, lease: () => completeLease?.(), start: () => completeStart?.(), signaling: () => signaling };
}

for (const [leaseDelay, startDelay] of [[0, 35000], [9000, 115000]]) {
  test(`desktop START succeeds after lease ${leaseDelay}ms and HTTP ${startDelay}ms`, async ({ page }) => {
    const state = await portal(page);
    await page.getByRole("button", { name: /Fixture display/ }).click();
    await expect.poll(() => state.posts.filter(p => p.path.endsWith("/control/lease")).length).toBe(1);
    expect(state.openings()).toBe(1);
    expect(state.signaling()).toBe(0);
    await page.clock.fastForward(leaseDelay);
    state.lease();
    await expect.poll(() => state.posts.filter(p => p.path.endsWith("/stream/start")).length).toBe(1);
    await page.clock.fastForward(startDelay);
    state.start();
    await expect.poll(state.signaling).toBe(1);
    expect(state.openings()).toBe(1);
    expect(state.posts.filter(p => p.path.endsWith("/stream/stop") || p.path.endsWith("/control/release"))).toEqual([]);
    await expect(page.getByText("Время запуска истекло.", { exact: false })).toHaveCount(0);
  });
}

test("one lease renews while input attaches and detaches", async ({page}) => {
  const commands: string[] = [];
  let renewals = 0;
  await page.routeWebSocket("**/portal/ws", socket => {
    socket.onMessage(raw => {
      const { id, op, channel, lease, data } = JSON.parse(String(raw));
      if (op === "data") commands.push(JSON.parse(data).type);
      if (op !== "open") return;
      socket.send(JSON.stringify({id,op}));
      const reply = (value: object) => socket.send(JSON.stringify({id, op:"data", data:JSON.stringify(value)}));
      if (channel === "control") {
        reply({type:"hello", lease_id:lease});
        reply({type:"presence",online:true,desktop_available:true,stale:false});
      }
      if (channel === "renew") { renewals++; reply({status:200}); }
    });
  });
  const state = await portal(page);
  await page.getByRole("button", {name:/Fixture display/}).click();
  await expect.poll(()=>state.posts.length).toBeGreaterThan(0);
  state.lease();
  await expect.poll(()=>state.posts.some(p=>p.path.endsWith("/stream/start"))).toBe(true);
  state.start();
  await expect.poll(state.signaling).toBe(1);
  await page.getByRole("button",{name:"Включить управление", exact:true}).click({timeout:5000});
  await expect(page.getByRole("button",{name:"Отключить управление",exact:true})).toBeEnabled();
  await page.clock.fastForward(5000);
  await expect.poll(()=>renewals).toBe(1);
  expect(commands).toEqual(["input_heartbeat","input_heartbeat"]);
  await page.getByRole("button",{name:"Отключить управление",exact:true}).click();
  await expect.poll(()=>state.posts.filter(p=>p.path.endsWith("/control/scope")).map(p=>p.body.scope)).toEqual(["input","stream"]);
  await page.clock.fastForward(5000);
  await expect.poll(()=>renewals).toBe(2);
  expect(state.posts.filter(p=>p.path.endsWith("/control/lease"))).toHaveLength(1);
  expect(commands).toHaveLength(2);
  await page.getByRole("button", { name: "Включить управление", exact: true }).click();
  await expect(page.getByRole("button", { name: "Отключить управление", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Видеостена", exact: true }).click();
  await expect(page.getByTitle("Остановить экран 773")).toBeVisible();
  expect(state.posts.filter(p => p.path.endsWith("/control/scope")).map(p => p.body.scope)).toEqual(["input","stream","input","stream"]);
  expect(state.openings()).toBe(1);
  expect(state.releases).toEqual([]);
  await page.getByTitle("Остановить экран 773").click();
  await expect.poll(() => state.releases).toEqual([expect.stringContaining("/control/lease/11111111-")]);
});

test("cancelled desktop START cannot attach its late response", async ({ page }) => {
  const state = await portal(page);
  await page.getByRole("button", { name: /Fixture display/ }).click();
  await expect.poll(() => state.posts.length).toBeGreaterThan(0);
  state.lease();
  await expect.poll(() => state.posts.filter(p => p.path.endsWith("/stream/start")).length).toBe(1);
  await page.getByText("Отменить запуск", { exact: true }).click();
  await page.clock.fastForward(35000);
  state.start();
  await expect.poll(() => state.releases).toEqual([expect.stringContaining("/control/lease/11111111-")]);
  expect(state.signaling()).toBe(0);
  expect(state.posts.filter(p => p.path.endsWith("/stream/start"))).toHaveLength(1);
});

test("selecting a secondary display starts it once and hiding the tree preserves playback", async ({ page }) => {
  const state = await portal(page);
  await page.getByRole("button", { name: /Second display/ }).click();
  await expect.poll(() => state.posts.filter(p => p.path.endsWith("/control/lease")).length).toBe(1);
  state.lease();
  await expect.poll(() => state.posts.find(p => p.path.endsWith("/stream/start"))?.body.source_id).toBe("display:second");
  state.start();
  await expect.poll(state.signaling).toBe(1);
  await page.getByRole("button", { name: "Скрыть дерево" }).click();
  await expect(page.getByRole("tree")).toBeHidden();
  await page.getByRole("button", { name: "Показать дерево" }).click();
  await expect(page.getByRole("tree")).toBeVisible();
  expect(state.posts.filter(p => p.path.endsWith("/stream/start"))).toHaveLength(1);
  expect(state.posts.filter(p => p.path.endsWith("/stream/stop"))).toHaveLength(0);
  for (const width of [1270, 840, 390, 360]) {
    await page.setViewportSize({ width, height: 780 });
    const bar = page.getByRole("toolbar");
    await expect(bar.getByRole("button", { name: "Видеостена" })).toBeEnabled();
    await expect.poll(() => bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(bar.getByRole("button", { name: "Полноэкранный режим видео" })).toBeInViewport();
  }
  expect(state.openings()).toBe(1);
});

test("a failed Janus handshake never acquires a lease or starts a producer", async ({ page }) => {
  const state = await portal(page);
  await page.evaluate(() => {
    window.WebSocket = new Proxy(window.WebSocket, {
      construct(target, args) {
        if (String(args[0]).endsWith("/janus-ws")) throw new Error("fixture unavailable");
        return Reflect.construct(target, args);
      },
    });
  });
  await page.getByRole("button", { name: /Fixture display/ }).click();
  await expect(page.getByText("fixture unavailable", { exact: false }).first()).toBeVisible();
  expect(state.posts).toHaveLength(0);
});

test("exclusive decoder adjustment and shared recovery", async ({ page }) => {
  await page.addInitScript(() => {
    let n = 0;
    // The signaling fixture has no inbound video track. Supply the playing
    // element that corresponds to its simulated decoder counters.
    Object.defineProperty(HTMLVideoElement.prototype, "paused", { get: () => false });
    Object.defineProperty(RTCPeerConnection.prototype, "connectionState", { get: () => "connected" });
    Object.defineProperty(RTCPeerConnection.prototype, "getStats", { value: async () => {
      n++;
      return new Map([["in", { id: "in", type: "inbound-rtp", kind: "video", timestamp: n * 1000,
        packetsReceived: n * 100, packetsLost: 0, framesReceived: n * 20,
        framesDecoded: n * 10, framesDropped: n * 8, totalDecodeTime: n * .4 }]]);
    } });
  });
  const probe = { viewers: 1, step: 0 };
  const state = await portal(page, probe);
  await page.getByRole("button", { name: /Fixture display/ }).click();
  await expect.poll(() => state.posts.some(p => p.path.endsWith("/control/lease"))).toBe(true);
  state.lease();
  await expect.poll(() => state.posts.some(p => p.path.endsWith("/stream/start"))).toBe(true);
  state.start();
  await page.getByRole("button", { name: "Состояние экрана и потока" }).hover();
  await expect(page.getByTestId("stream-quality-details")).toContainText("Перегрузка декодера");
  await expect.poll(() => probe.step, { timeout: 7500 }).toBe(1);
  probe.viewers = 2;
  await expect.poll(() => probe.step, { timeout: 8500 }).toBe(0);
  expect(state.posts.filter(p => p.path.endsWith("/stream/quality")).map(p => p.body.raster_step)).toEqual([1, 0]);
  expect(state.posts.filter(p => p.path.endsWith("/stream/start"))).toHaveLength(1);
});
