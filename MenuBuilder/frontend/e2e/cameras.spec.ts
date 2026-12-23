import { expect, test, type Page } from "@playwright/test";

async function openQuality(page: Page) {
  await page.getByRole("button", { name: "Качество камеры", exact: true }).click();
  await page.getByText("Дополнительно", { exact: true }).click();
}
async function openConnection(page: Page) {
  await page.getByRole("button", { name: "Команды камеры", exact: true }).click();
  await page.getByRole("menuitem", { name: "Подключение…", exact: true }).click();
}
async function powerOff(page: Page) {
  await page.getByRole("button", { name: "Команды камеры", exact: true }).click();
  await page.getByRole("menuitem", { name: "Выключить", exact: true }).last().click();
}
async function cameraPortal(page: Page, options: { ircut?: boolean; startGate?: () => Promise<void>; onWatch?: (invalidate: () => void) => void; stateRead?: () => number; playing?: boolean; inventoryUnavailable?: boolean; inventoryGate?: () => Promise<void>; viewer?: boolean; busy?: boolean; offline?: boolean; stale?: boolean; lost?: boolean; unauthorized?: boolean; native?: boolean; nativeAuto?: boolean; revisionAfterPoll?: boolean; rejectStart?: boolean; credentialReady?: boolean; credentialLost?: boolean; credentialUnauthorized?: boolean; searchWaiting?: boolean; enrollmentWaiting?: boolean; runtimeDisabled?: boolean } = {}) {
  const posts: { path: string; body: any }[] = [];
  await page.routeWebSocket("**/api/v1/video/portal/ws", socket => socket.onMessage(raw => {
    const { id, op, channel } = JSON.parse(String(raw));
    if (op !== "open") return;
    socket.send(JSON.stringify({ id, op }));
    if (channel === "watch") options.onWatch?.(() => socket.send(JSON.stringify({
      id, op: "data", data: JSON.stringify({ type: "invalidate" }),
    })));
  }));
  await page.routeWebSocket("**/janus-ws", socket => socket.onMessage(raw => {
    const message = JSON.parse(String(raw));
    socket.send(JSON.stringify({ janus: "success", transaction: message.transaction,
      data: { id: message.janus === "create" ? 1 : 2 } }));
  }));
  if (options.playing) {
    await page.addInitScript(() => {
      const callbacks = new Map<number, VideoFrameRequestCallback>();
      let next = 0;
      HTMLVideoElement.prototype.requestVideoFrameCallback = function(callback) { callbacks.set(++next, callback); return next; };
      HTMLVideoElement.prototype.cancelVideoFrameCallback = function(id) { callbacks.delete(id); };
      (window as any).__decodedFrame = () => {
        const pending = [...callbacks]; callbacks.clear();
        for (const [, callback] of pending) callback(performance.now(), {} as VideoFrameCallbackMetadata);
        return pending.length;
      };
    });
  }
  const ircutTasks = new Map<string, any>();
  let ircut: any = options.ircut ? { ircut_revision: "siplite-ircut/1.0.0", methods: [169],
    camera_mac: "02:00:00:00:00:01", boot_id: "11111111-1111-4111-8111-111111111111",
    revision: "c".repeat(64), configured_pair: [11, 10], session_id: "", state: "idle", reason: "not_started",
    phase: 0, stage: 0, frame: 0, parked: true, configuration_restored: true, recovery_required: false } : undefined;
  let operation = "";
  let config: any = { video0: { size: "1280x720", fps: 15, bitrate: 1024 }, nightMode: { lightMonitor: false } };
  if (options.nativeAuto) config.video0 = { codec: "h265", size: "", fps: 0, bitrate: 0 };
  let reads = 0;
  let power = true;
  let credentialState: "active" | "cleared" | null = null;
  let searchOperation = "";
  let cancelled = false;
  const snapshot = () => ({ ircut, media_observations: options.native ? [{ source_id: "cam:ip000001", actual_track: { codec: "h265" } }] : [], snapshot_id: "fixture-snapshot", operation_id: operation, received_at: new Date(Date.now() - (options.stale ? 400000 : 0)).toISOString(), observed_at:
    new Date(Date.now() - (options.stale ? 400000 : 0)).toISOString(), cameras: [{
      camera_id: "cam:ip000001", status: "ready", revision: (options.revisionAfterPoll && reads > 1 ? "b" : "a").repeat(64), config,
      ...(options.native ? { camera_contract_revision: "siplite-camera/1.0.0" } : {}),
      ...(options.nativeAuto ? { actual_track: { codec: "h265", width: 2592, height: 1944, fps: 20, level_id: 153, bit_depth: 8, chroma: "420" } } : {}),
      auth_source: credentialState === "active" ? "custom" : "native",
      ...(options.native ? { discovery: { generation: 2, state: cancelled ? "cancelled" : searchOperation && options.searchWaiting ? "resolving_ip" : "ready", physical_port: 2, ethernet_mode: "switch", candidates: [
        { candidate_id: "verified", mac: "02:00:00:00:00:01", ip: "192.0.2.10", native_api: "supported", auth: "verified", port_verified: true },
        { candidate_id: "unverified", mac: "02:00:00:00:00:02", ip: "192.0.2.11", native_api: "unknown", auth: "unknown", port_verified: false },
      ] } } : {}),
      power: { enabled: power, observed_at: new Date().toISOString() },
      capabilities: { ...(options.native ? { methods: [160, 161, 165, 166], fields: [
          { path: "video0.fps", type: "integer", read: true, write: true, disruptive: true, reason: null, minimum: 0, maximum: 30, values: [] },
          { path: "video0.size", type: "string", read: true, write: true, disruptive: true, reason: null, minimum: null, maximum: null, values: [] },
        ] } : {}), quality: { presets: [{ id: "medium", available: true }, { id: "hd", available: true }] },
        day_night: { write: true, modes: ["auto", "day", "night"] }, power: { available: true, actions: ["on", "off", "restart"] } },
    }] });
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postData() ? request.postDataJSON() : null;
    if (request.method() === "POST" || request.method() === "DELETE") posts.push({ path, body });
    let data: any = {};
    if (path === "/api/auth/me") data = { username: "fixture", org_id: 1, role_id: options.viewer ? 4 : 3,
      role: options.viewer ? "viewer" : "user", site_mode: "classic", permissions: ["video:view"], timezone: "UTC" };
    if (path.includes("/internal/v1/devices")) data = { items: [4619, 4623].map(device_id => ({
      device_id, sn: `fixture-${device_id}`, connection: { last_checked_result: !options.offline },
      device_tags: device_id === 4619 ? [{ tag: "sys", value: "ESP32" }, { tag: "camera", value: "openipc" }] : [{ tag: "sys", value: "ESP32" }],
    })), pages: 1, total: 2, stats: {} };
    if (path === "/api/settings/terminals") data = { items: [{ id: 1, device_id: 4619, sn: "fixture-4619", note: "Вход", address: "Первый этаж", is_active: true }], total_count: 1 };
    if (path.endsWith("/admission/prepare")) {
      if (options.runtimeDisabled) { await route.fulfill({ status: 503, json: { detail: { code: "camera_runtime_disabled" } } }); return; }
      data = { ticket: "opaque-prepared" };
    }
    if (path.endsWith("/admission/enrollment")) data = { enrolled: !options.enrollmentWaiting };
    if (path.endsWith("/admission/readiness")) data = { ticket: "opaque-ready" };
    if (path.endsWith("/inventory")) { await options.inventoryGate?.(); data = { displays: [], cameras: [{ camera_id: "cam:ip000001", available: !options.inventoryUnavailable }] }; }
    if (path.endsWith("/control/status")) data = { agent: { online: !options.offline }, lease: { active: !!options.busy } };
    if (path.endsWith("/control/lease") && request.method() === "POST") data = { lease_id: "11111111-1111-4111-8111-111111111111", keepalive_sec: 10 };
    if (path.endsWith("/stream/start") && options.rejectStart) { await route.fulfill({ status: 422, json: { detail: { code: "camera_h265_unsupported", message: "H.265 недоступен для выбранного источника" } } }); return; }
    if (path.endsWith("/stream/start") && options.playing) { await options.startGate?.(); data = { stream_instance_id: "fixture-stream", state: "running", media: { janus_ws: "/janus-ws", mountpoint_id: 1 } }; }
    if (path.endsWith("/stream/state") && options.stateRead) {
      const status = options.stateRead();
      if (status !== 200) { await route.fulfill({ status, json: { detail: "fixture_state_error" } }); return; }
    }
    if (path.endsWith("/control/keepalive") && options.playing) data = { renew_status: "server_accepted" };
    if (path === "/api/cameras/4619") { reads++; data = { device_id: 4619, terminal_online: !options.offline, lease_active: !!options.busy, snapshot: snapshot() }; }
    if (path === "/api/cameras/4619/credentials") {
      if (request.method() === "POST") {
        if (options.credentialUnauthorized) { await route.fulfill({ status: 401, json: { detail: "denied" } }); return; }
        if (options.credentialLost) { await route.abort("failed"); return; }
        operation = body.operation_id;
        credentialState = body.action === "clear" ? "cleared" : "active";
        data = { id: operation, state: credentialState };
      } else data = { vault_ready: !!options.credentialReady, recipient_ready: !!options.credentialReady, has_active: credentialState === "active",
        active_operation_id: credentialState === "active" ? operation : null, pending_operation_id: null,
        last_operation_id: credentialState === "active" ? operation : null, latest_operation_id: operation || null, latest_state: credentialState };
    }
    if (path.endsWith("/ircut") && request.method() === "POST") {
      if (body.action === "start") ircut = { ...ircut, session_id: body.session_id, phase: 3, state: "running", configuration_restored: false };
      if (body.action === "status" || body.action === "cancel") ircut = { ...ircut, phase: 12, state: "completed",
        reason: body.action === "cancel" ? "cancelled" : "weak_or_noisy_transition", configuration_restored: true };
      ircutTasks.set(body.operation_id, { ...ircut }); data = { id: body.operation_id };
    }
    if (path.endsWith("/commands") && request.method() === "POST") {
      if (options.unauthorized) { await route.fulfill({ status: 401, json: { detail: "Сессия истекла" } }); return; }
      if (options.lost) { await route.abort("failed"); return; }
      operation = ["discover", "cancel_discovery", "bind"].includes(body.action) ? body.operation_id : "22222222-2222-4222-8222-222222222222";
      if (body.action === "discover") searchOperation = operation;
      if (body.action === "cancel_discovery") cancelled = true;
      if (body.action === "quality") config = { ...config, video0: { size: "640x360", fps: 10, bitrate: 768 } };
      if (body.action === "power" && body.value === "off") power = false;
      if (body.action === "patch") for (const [section, fields] of Object.entries(body.patch)) config[section] = { ...config[section], ...fields as object };
      data = { id: operation };
    }
    if (path.includes("/commands/")) data = { id: operation, status: 3, results: [{ status_code: 200,
      result: { status: "ok", operation_id: operation, snapshot_id: "fixture-snapshot", applied_fields: [] } }] };
    if (options.searchWaiting && searchOperation && path.endsWith(`/commands/${searchOperation}`)) data = { id: searchOperation, status: 2, results: [] };
    if (path.includes("/commands/") && ircutTasks.has(path.split("/").at(-1)!)) {
      const id = path.split("/").at(-1)!;
      data = { id, status: 3, results: [{ status_code: 200, result: { ircut: ircutTasks.get(id) } }] };
    }
    await route.fulfill({ json: data });
  });
  await page.goto("/cameras?device_id=4619");
  await expect(page.getByRole("button", { name: "Качество камеры", exact: true })).toBeVisible();
  return posts;
}

test("native field draft survives polling and sends only the changed field", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true });
  await openQuality(page);
  await page.getByRole("spinbutton", { name: "Частота кадров, FPS" }).fill("20");
  await page.waitForTimeout(5500);
  await expect(page.getByRole("spinbutton", { name: "Частота кадров, FPS" })).toHaveValue("20");
  await page.getByRole("button", { name: "Применить", exact: true }).click();
  await expect(page.getByText("Настройки применены и подтверждены камерой", { exact: true })).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].body).toMatchObject({ action: "patch", expected_revision: "a".repeat(64), patch: { video0: { fps: 20 } } });
  expect(Object.keys(posts[0].body.patch.video0)).toEqual(["fps"]);
});

test("native automatic settings display SPS separately and never copy actual size into a patch", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, nativeAuto: true });
  await page.getByRole("button", { name: "Состояние камеры и потока" }).hover();
  await expect(page.getByText("H.265 · Native · FPS: Auto · Битрейт: Auto", { exact: true })).toBeVisible();
  await expect(page.getByText("H.265 · 2592×1944 · 20 FPS · Level 5.1 · 8-bit · 420", { exact: true })).toBeVisible();
  await openQuality(page);
  await expect(page.getByRole("combobox", { name: "Разрешение камеры", exact: true })).toBeVisible();
  await expect(page.getByRole("spinbutton", { name: "Частота кадров, FPS", exact: true })).toHaveValue("0");
  await page.getByRole("spinbutton", { name: "Частота кадров, FPS", exact: true }).fill("15");
  await page.getByRole("button", { name: "Применить", exact: true }).click();
  await expect(page.getByText("Настройки применены и подтверждены камерой", { exact: true })).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].body.patch).toEqual({ video0: { fps: 15 } });
});

test("returning to native sends empty size and zero FPS unchanged", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true });
  await openQuality(page);
  await page.getByRole("combobox", { name: "Разрешение камеры", exact: true }).click();
  await page.getByRole("option", { name: "Native / Auto", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Частота кадров, FPS", exact: true }).fill("0");
  await page.getByRole("button", { name: "Применить", exact: true }).click();
  await expect(page.getByText("Настройки применены и подтверждены камерой", { exact: true })).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].body.patch).toEqual({ video0: { size: "", fps: 0 } });
});

test("new camera revision preserves the draft and blocks stale apply", async ({ page }) => {
  await page.clock.install();
  const posts = await cameraPortal(page, { native: true, revisionAfterPoll: true });
  await openQuality(page);
  await page.getByRole("spinbutton", { name: "Частота кадров, FPS" }).fill("20");
  await page.clock.fastForward(31000);
  await expect(page.getByText(/Ваши правки сохранены/)).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole("spinbutton", { name: "Частота кадров, FPS" })).toHaveValue("20");
  await expect(page.getByRole("button", { name: "Применить", exact: true })).toBeDisabled();
  expect(posts).toEqual([]);
});

test("discovery is explicit and an unverified port candidate cannot be bound", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true });
  await openConnection(page);
  await expect(page.getByText("192.0.2.10", { exact: true })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "192.0.2.11" }).getByRole("button", { name: "Выбрать", exact: true })).toBeDisabled();
  expect(posts).toEqual([]);
  await page.getByRole("button", { name: "Найти камеру на port-2", exact: true }).click();
  await expect(page.getByText("Поиск завершён. Выберите камеру с подтверждённым port-2.", { exact: true })).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].body.action).toBe("discover");
});

test("discovery progress and cancellation use a distinct targeted operation", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, searchWaiting: true });
  await openConnection(page);
  await page.getByRole("button", { name: "Найти камеру на port-2", exact: true }).click();
  await expect(page.getByText("Ищем IP камеры…", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Остановить поиск", exact: true }).click();
  await expect(page.getByText("Отмена поиска подтверждена", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Найти камеру на port-2", exact: true })).toBeEnabled();
  expect(posts).toHaveLength(2);
  expect(posts[1].body).toMatchObject({ action: "cancel_discovery", target_operation_id: posts[0].body.operation_id });
  expect(posts[1].body.operation_id).not.toBe(posts[0].body.operation_id);
});

test("explicit camera HEVC refusal never creates a legacy route or H264 restart", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(RTCRtpReceiver, "getCapabilities", { value: () => ({ codecs: [{ mimeType: "video/H264" }, { mimeType: "video/H265" }] }) }));
  const posts = await cameraPortal(page, { native: true, rejectStart: true });
  await page.getByRole("button", { name: "Качество камеры", exact: true }).click();
  await page.getByRole("combobox", { name: "Кодек общего потока", exact: true }).click();
  await page.getByText("H.265", { exact: true }).last().click();
  await page.getByRole("button", { name: "Закрыть", exact: true }).click();
  await page.getByRole("button", { name: "Начать просмотр", exact: true }).click();
  await expect(page.getByText("H.265 недоступен для выбранного источника").first()).toBeVisible();
  const starts = posts.filter(item => item.path.endsWith("/stream/start"));
  expect(starts).toHaveLength(1);
  expect(starts[0].body).toMatchObject({ mode: "camera", profile: "low", source_id: "cam:ip000001", codec_policy: "h265", browser_codecs: { h264: true, h265: true } });
  expect(posts.some(item => item.path.endsWith("/sessions"))).toBe(false);
});

test("credential entry uses the private endpoint and clears secrets from UI/storage", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, credentialReady: true });
  await openConnection(page);
  await page.getByRole("textbox", { name: "Логин камеры", exact: true }).fill("private-fixture-login");
  await page.getByLabel("Пароль камеры", { exact: true }).fill("private-fixture-password");
  await page.getByRole("button", { name: "Сохранить и применить", exact: true }).click();
  await expect(page.getByText("Применение и сохранение учётных данных подтверждены", { exact: true })).toBeVisible();
  expect(posts.filter(item => item.path.endsWith("/credentials"))).toHaveLength(1);
  expect(posts[0].body).toMatchObject({ action: "replace", username: "private-fixture-login", password: "private-fixture-password" });
  await expect(page.getByLabel("Пароль камеры", { exact: true })).toHaveValue("");
  await expect(page.getByRole("textbox", { name: "Логин камеры", exact: true })).toHaveValue("");
  const stored = await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }));
  expect(stored).not.toContain("private-fixture");
});

test("lost credential response blocks viewing after reload without repeating POST", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, credentialReady: true, credentialLost: true });
  await openConnection(page);
  await page.getByRole("textbox", { name: "Логин камеры", exact: true }).fill("private-fixture-login");
  await page.getByLabel("Пароль камеры", { exact: true }).fill("private-fixture-password");
  await page.getByRole("button", { name: "Сохранить и применить", exact: true }).click();
  await expect(page.getByText("Ответ не подтверждён. Автоматического повтора нет.", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Начать просмотр", exact: true })).toBeDisabled();
  expect(posts.filter(item => item.path.endsWith("/credentials"))).toHaveLength(1);
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }))).not.toContain("private-fixture");
});

test("camera list uses explicit tags, includes offline, and never starts an offline camera", async ({ page }) => {
  const posts = await cameraPortal(page, { offline: true });
  await page.getByRole("button", { name: "Выбрать камеру", exact: true }).click();
  await expect(page.getByText("Первый этаж").first()).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "Вход" })).toContainText("Офлайн");
  await page.getByRole("listitem").filter({ hasText: "Вход" }).getByRole("button").click();
  await expect(page.getByText("4623", { exact: true })).toHaveCount(0);
  expect(posts).toEqual([]);
  await expect(page.getByRole("button", { name: "Начать просмотр", exact: true })).toBeDisabled();
});

test("manual raster applies with revision and correlated result, without stream commands", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true });
  await openQuality(page);
  await page.getByRole("combobox", { name: "Разрешение камеры" }).click();
  await page.getByRole("option", { name: /1920.*1080/ }).click();
  await page.getByRole("button", { name: "Применить", exact: true }).click();
  await expect(page.getByText("Настройки применены и подтверждены камерой", { exact: true })).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].body).toMatchObject({ action: "patch", patch: { video0: { size: "1920x1080" } }, expected_revision: "a".repeat(64), allow_disruptive: true });
});

test("power off needs confirmation, cancelled action emits nothing", async ({ page }) => {
  const posts = await cameraPortal(page);
  await powerOff(page);
  await page.getByRole("button", { name: "Отмена", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  expect(posts).toEqual([]);
  await powerOff(page);
  await page.getByRole("dialog").getByRole("button", { name: "Выключить", exact: true }).click();
  await expect(page.getByText(/Состояние выхода питания подтверждено/)).toBeVisible();
  expect(posts[0].body).toMatchObject({ action: "power", value: "off", expected_power_on: true });
});

for (const options of [{ busy: true }, { viewer: true }, { stale: true }]) {
  test(`settings stay disabled for ${JSON.stringify(options)}`, async ({ page }) => {
    const posts = await cameraPortal(page, { ...options, native: true });
    await openQuality(page);
    await expect(page.getByRole("spinbutton", { name: "Частота кадров, FPS", exact: true })).toBeDisabled();
    expect(posts).toEqual([]);
  });
}

test("lost command response is not replayed and remains blocked after reload", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, lost: true });
  await openQuality(page);
  await page.getByRole("spinbutton", { name: "Частота кадров, FPS" }).fill("20");
  await page.getByRole("button", { name: "Применить", exact: true }).click();
  await expect(page.getByRole("button", { name: "Применить", exact: true })).toBeDisabled();
  await page.reload();
  await openQuality(page);
  await expect(page.getByRole("spinbutton", { name: "Частота кадров, FPS" })).toBeDisabled();
  expect(posts).toHaveLength(1);
});

test("creation wizard submits Camera OpenIPC as ESP32 plus camera profile", async ({ page }) => {
  let created: any;
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    let data: any = {};
    if (path === "/api/auth/me") data = { username: "fixture", org_id: 1, role_id: 3, site_mode: "classic", timezone: "UTC", permissions: ["*"] };
    if (path === "/api/settings/terminals") {
      if (route.request().method() === "POST") {
        created = route.request().postDataJSON();
        data = { terminal_id: 9, device_id: 1000009, sn: "fixture-new", sys: "esp32", camera: "openipc",
          operation_id: "fixture", correlation_id: "fixture", pin: null,
          readiness: { record: "ready", certificate: "pending", iot: "ready", online: "offline" } };
      } else data = { items: [], total_count: 0 };
    }
    if (path.includes("/internal/v1/devices")) data = { items: [], pages: 1, total: 0 };
    await route.fulfill({ json: data });
  });
  await page.goto("/settings/terminals");
  await page.getByRole("button", { name: /Подключить терминал \(Мастер\)/ }).click();
  await page.getByLabel("Тип терминала").click();
  await page.getByText("Camera OpenIPC", { exact: true }).click();
  await page.getByRole("button", { name: /Создать и получить PIN/ }).click();
  await expect.poll(() => created).toMatchObject({ sys: "esp32", camera: "openipc" });
});

test("camera command 401 never refreshes or replays POST", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, unauthorized: true });
  await openQuality(page);
  await page.getByRole("spinbutton", { name: "Частота кадров, FPS" }).fill("20");
  await page.getByRole("button", { name: "Применить", exact: true }).click();
  await expect(page.getByText("Сессия истекла", { exact: true })).toBeVisible();
  expect(posts).toHaveLength(1);
});


test("camera admission can be cancelled before lease and never sends START", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, enrollmentWaiting: true });
  await page.getByRole("button", { name: "Начать просмотр", exact: true }).click();
  await expect.poll(() => posts.filter(p => p.path.endsWith("/admission/enrollment")).length).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Отменить запуск", exact: true }).click();
  await page.waitForTimeout(800);
  expect(posts.filter(p => /\/(control\/lease|stream\/start|admission\/readiness)$/.test(p.path))).toEqual([]);
  expect(posts.filter(p => p.path.endsWith("/admission/prepare"))).toHaveLength(1);
});

test("disabled runtime fails visibly without obtaining a lease", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, runtimeDisabled: true });
  await page.getByRole("button", { name: "Начать просмотр", exact: true }).click();
  await expect(page.getByText("Новый режим камеры ещё не включён на сервере.").first()).toBeVisible();
  expect(posts.filter(p => p.path.endsWith("/control/lease") || p.path.endsWith("/stream/start"))).toEqual([]);
});

test("camera preparation still expires at its original thirty-second deadline", async ({ page }) => {
  await page.clock.install();
  // Keep the local watch open: disconnected-watch polling otherwise replaces
  // the transient timeout text with its empty-stream fixture after retirement.
  const posts = await cameraPortal(page, { native: true, enrollmentWaiting: true });
  // install() alone continues wall time during locator/HTTP waits. Freeze before
  // START so the interval below is measured from this attempt, not test setup.
  await page.clock.pauseAt(await page.evaluate(() => new Date(Date.now() + 1000)));
  await page.getByRole("button", { name: "Начать просмотр", exact: true }).click();
  await expect.poll(() => posts.filter(p => p.path.endsWith("/admission/enrollment")).length).toBeGreaterThan(0);
  // Allow the intercepted HTTP response to settle before advancing past its own timeout.
  for (let poll = 1; poll <= 19; poll++) {
    await expect.poll(() => posts.filter(p => p.path.endsWith("/admission/enrollment")).length).toBe(poll);
    await page.waitForLoadState("networkidle");
    await page.clock.runFor(1500);
  }
  await page.clock.runFor(500);
  await expect(page.getByRole("button", { name: "Отменить запуск", exact: true })).toBeVisible();
  await page.clock.runFor(1001);
  // Allow the outstanding enrollment response and its next wakeup to settle.
  await expect.poll(async () => {
    await page.clock.fastForward(1500);
    return page.getByRole("toolbar").getByRole("status").innerText();
  }).toBe("Ошибка");
  await expect(page.getByRole("toolbar").getByRole("status")).toHaveText("Ошибка");
  await expect(page.getByRole("button", { name: "Начать просмотр", exact: true })).toBeEnabled();
  const pollsAtDeadline = posts.filter(p => p.path.endsWith("/admission/enrollment")).length;
  await page.clock.fastForward(1000);
  expect(posts.filter(p => p.path.endsWith("/admission/enrollment"))).toHaveLength(pollsAtDeadline);
  expect(posts.filter(p => /\/(control\/lease|stream\/start|admission\/readiness)$/.test(p.path))).toEqual([]);
  expect(posts.filter(p => p.path.endsWith("/admission/prepare"))).toHaveLength(1);
});

for (const [profile, label] of [["low", "Native"]] as const) {
  test(`camera ${label} chooses common quality policy without RPC163 or automatic retry`, async ({ page }) => {
    const posts = await cameraPortal(page, { native: true, nativeAuto: true, rejectStart: true });
    await page.getByRole("button", { name: "Начать просмотр", exact: true }).click();
    await expect.poll(() => posts.filter(p => p.path.endsWith("/stream/start")).length).toBe(1);
    const prepare = posts.find(p => p.path.endsWith("/admission/prepare"));
    const start = posts.find(p => p.path.endsWith("/stream/start"));
    expect(prepare?.body.profile_id).toBe(profile);
    expect(start?.body.profile).toBe(profile);
    expect(start?.body.camera_admission_ticket).toBe("opaque-ready");
    await page.waitForTimeout(800);
    expect(posts.filter(p => p.path.endsWith("/admission/prepare"))).toHaveLength(1);
    expect(posts.filter(p => p.path.endsWith("/stream/start"))).toHaveLength(1);
    expect(posts.filter(p => p.path.endsWith("/commands"))).toEqual([]);
  });
}


test("native inventory refresh blocks START until the selected source resolves", async ({ page }) => {
  let release: (() => void) | undefined;
  let pending = false;
  const posts = await cameraPortal(page, { native: true, rejectStart: true,
    inventoryGate: () => pending ? new Promise<void>(resolve => { release = resolve; }) : Promise.resolve() });
  const start = page.getByRole("button", { name: "Начать просмотр", exact: true });
  await expect(start).toBeEnabled();
  pending = true;
  await page.getByRole("button", { name: "Команды камеры" }).click();
  await page.getByRole("menuitem", { name: "Обновить", exact: true }).click();
  await expect.poll(() => !!release).toBe(true);
  await expect(start).toBeDisabled();
  expect(posts.filter(p => /\/(admission\/prepare|control\/lease|stream\/start)$/.test(p.path))).toEqual([]);
  pending = false; release!();
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(() => posts.filter(p => p.path.endsWith("/stream/start")).length).toBe(1);
  expect(posts.find(p => p.path.endsWith("/stream/start"))?.body).toMatchObject({ mode: "camera", source_id: "cam:ip000001", camera_admission_ticket: "opaque-ready" });
  expect(posts.filter(p => p.path.endsWith("/admission/prepare"))).toHaveLength(1);
});

test("first native START waits for initial inventory and never uses a legacy source", async ({ page }) => {
  let release: (() => void) | undefined;
  const posts = await cameraPortal(page, { native: true, rejectStart: true,
    inventoryGate: () => new Promise<void>(resolve => { release = resolve; }) });
  const start = page.getByRole("button", { name: "Начать просмотр", exact: true });
  await expect.poll(() => !!release).toBe(true);
  await expect(start).toBeDisabled();
  expect(posts).toEqual([]);
  release!();
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(() => posts.filter(p => p.path.endsWith("/stream/start")).length).toBe(1);
  expect(posts.find(p => p.path.endsWith("/stream/start"))?.body).toMatchObject({ mode: "camera", source_id: "cam:ip000001", camera_admission_ticket: "opaque-ready" });
  expect(posts.filter(p => p.path.endsWith("/admission/prepare"))).toHaveLength(1);
});


test("native RTSP admission ignores the legacy RTP inventory availability flag", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, inventoryUnavailable: true, rejectStart: true });
  // Native selection is made by the rendered camera page, never test state injection.
  await expect(page.getByRole("combobox", { name: "Источник видео", exact: true })).toHaveCount(0);
  const start = page.getByRole("button", { name: "Начать просмотр", exact: true });
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(() => posts.filter(p => p.path.endsWith("/stream/start")).length).toBe(1);
  expect(posts.filter(p => p.path.endsWith("/admission/prepare"))).toHaveLength(1);
  expect(posts.filter(p => p.path.endsWith("/admission/readiness"))).toHaveLength(1);
  expect(posts.find(p => p.path.endsWith("/stream/start"))?.body).toMatchObject({ mode: "camera", source_id: "cam:ip000001", camera_admission_ticket: "opaque-ready" });
  expect(posts.filter(p => p.path.endsWith("/commands"))).toEqual([]);
});


for (const loseFrames of [false, true]) {
  test(`camera label uses decoded frame freshness without changing stale controls (lost=${loseFrames})`, async ({ page }) => {
    await page.clock.install();
    const posts = await cameraPortal(page, { native: true, stale: true, playing: true });
    await page.getByRole("button", { name: "Начать просмотр", exact: true }).click();
    await expect(page.getByRole("button", { name: "Остановить просмотр", exact: true })).toBeVisible();
    // START/ACK/Janus success alone is not evidence of decoded frames.
    await expect(page.getByRole("toolbar").getByRole("status")).not.toHaveText("В эфире");
    await expect.poll(() => page.evaluate(() => (window as any).__decodedFrame())).toBeGreaterThan(0);
    await page.clock.runFor(1000);
    await expect(page.getByRole("toolbar").getByRole("status")).toHaveText("В эфире");
    await openQuality(page);
    await expect(page.getByRole("spinbutton", { name: "Частота кадров, FPS", exact: true })).toBeDisabled();
    expect(posts.filter(p => p.path.endsWith("/commands")).map(p => p.body.action)).toEqual(["refresh"]);
    if (loseFrames) {
      await page.clock.runFor(5001);
      await expect(page.getByRole("toolbar").getByRole("status")).not.toHaveText("В эфире");
      await expect(page.getByRole("toolbar").getByRole("status")).not.toHaveText("В эфире");
      await expect(page.getByRole("spinbutton", { name: "Частота кадров, FPS", exact: true })).toBeDisabled();
    }
  });
}


test("native watch defers only state GET until START settles and preserves later errors", async ({ page }) => {
  let invalidate: (() => void) | undefined;
  let completeStart: (() => void) | undefined;
  let stateReads = 0;
  let failState = false;
  const posts = await cameraPortal(page, { native: true, playing: true,
    onWatch: send => { invalidate = send; },
    startGate: () => new Promise<void>(resolve => { completeStart = resolve; }),
    stateRead: () => { stateReads++; return failState ? 422 : 200; } });
  await expect.poll(() => !!invalidate).toBe(true);
  await page.getByRole("button", { name: "Начать просмотр", exact: true }).click();
  await expect.poll(() => !!completeStart).toBe(true);
  const before = stateReads;
  const control = page.waitForResponse(response => response.url().endsWith("/control/status"));
  invalidate!();
  await control;
  expect(stateReads).toBe(before);
  expect(posts.filter(p => p.path.endsWith("/stream/stop"))).toEqual([]);
  completeStart!();
  await expect(page.getByRole("button", { name: "Остановить просмотр", exact: true })).toBeVisible();
  const normal = page.waitForResponse(response => response.url().includes("/stream/state?"));
  invalidate!();
  expect((await normal).status()).toBe(200);
  expect(stateReads).toBeGreaterThan(before);
  failState = true;
  const failed = page.waitForResponse(response => response.url().includes("/stream/state?"));
  invalidate!();
  expect((await failed).status()).toBe(422);
});


test("camera toolbar remains one compact row on desktop and mobile without implicit commands", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true });
  for (const width of [1280, 768, 390]) {
    await page.setViewportSize({ width, height: 860 });
    const toolbar = page.getByRole("toolbar");
    await expect(toolbar).toBeVisible();
    await expect(page.locator(".ant-layout-sider")).toHaveClass(/ant-layout-sider-collapsed/);
    const box = await toolbar.boundingBox();
    expect(box!.height).toBeLessThanOrEqual(46);
    expect(await toolbar.evaluate(el => el.scrollWidth <= el.clientWidth + 2)).toBe(true);
  }
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(page.locator(".ant-layout-sider")).toHaveClass(/ant-layout-sider-collapsed/);
  await page.getByRole("button", { name: "Развернуть разделы" }).click();
  await expect(page.locator(".ant-layout-sider")).not.toHaveClass(/ant-layout-sider-collapsed/);
  expect(posts).toEqual([]);
});

test("status supports hover focus and pinned click without sending camera commands", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, nativeAuto: true });
  const status = page.getByRole("button", { name: "Состояние камеры и потока" });
  await status.hover();
  await expect(page.getByText("H.265 · Native · FPS: Auto · Битрейт: Auto", { exact: true })).toBeVisible();
  await status.click();
  await page.mouse.move(20, 700);
  await expect(page.getByText("H.265 · Native · FPS: Auto · Битрейт: Auto", { exact: true })).toBeVisible();
  await status.press("Escape");
  await expect(page.getByText("H.265 · Native · FPS: Auto · Битрейт: Auto", { exact: true })).toBeHidden();
  await status.focus();
  await expect(page.getByText("H.265 · Native · FPS: Auto · Битрейт: Auto", { exact: true })).toBeVisible();
  expect(posts).toEqual([]);
});

test("custom raster is not a preset whitelist and an incomplete size cannot apply", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true });
  await openQuality(page);
  await page.getByRole("combobox", { name: "Разрешение камеры" }).click();
  await page.getByRole("option", { name: "Свой размер…", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Ширина кадра", exact: true }).fill("1664");
  await page.getByRole("spinbutton", { name: "Высота кадра", exact: true }).fill("");
  await expect(page.getByRole("button", { name: "Применить", exact: true })).toBeDisabled();
  await page.getByRole("spinbutton", { name: "Высота кадра", exact: true }).fill("936");
  await page.getByRole("button", { name: "Закрыть", exact: true }).click();
  await page.getByRole("button", { name: "Качество камеры" }).click();
  await expect(page.getByRole("spinbutton", { name: "Ширина кадра" })).toHaveValue("1664");
  await page.getByRole("button", { name: "Применить", exact: true }).click();
  await expect(page.getByText("Настройки применены и подтверждены камерой", { exact: true })).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].body.patch).toEqual({ video0: { size: "1664x936" } });
});

test("IR-cut requires confirmation and exposes configured diagnostic only, not search", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, ircut: true });
  await page.getByRole("button", { name: "Команды камеры" }).click();
  await expect(page.getByRole("menuitem", { name: /Поиск пинов/ })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Проверить IR-cut…", exact: true }).click();
  await page.getByRole("button", { name: "Проверить", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: "Проверить IR-cut?" });
  await expect(confirmation).toBeVisible();
  expect(posts.filter(p => p.path.endsWith("/ircut")).map(p => p.body.action)).toEqual(["inspect"]);
  await confirmation.getByRole("button", { name: "Проверить", exact: true }).click();
  await expect(page.getByText("Отклик недостаточно уверенный — результат требует проверки", { exact: true })).toBeVisible();
  await expect(page.getByText("Подтверждено", { exact: true })).toBeVisible();
  const diagnostic = posts.filter(p => p.path.endsWith("/ircut"));
  expect(diagnostic.map(p => p.body.action)).toEqual(["inspect", "start", "status"]);
  expect(diagnostic[1].body).toMatchObject({ allow_disruptive: true, boot_id: "11111111-1111-4111-8111-111111111111", expected_revision: "c".repeat(64) });
  expect(diagnostic[2].body.session_id).toBe(diagnostic[1].body.session_id);
  expect(diagnostic.some(p => p.body.pairs || p.body.action === "apply")).toBe(false);
});
test("camera catalog starts the selected camera from either view", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true });
  await page.goto("/cameras");
  const camera = page.getByRole("listitem").filter({ hasText: "Вход" }).getByRole("button");
  await expect(camera).toBeVisible();
  await page.getByText("Список", { exact: true }).click();
  expect(posts).toEqual([]);
  await camera.click();
  await expect.poll(() => posts.filter(p => p.path.endsWith("/admission/prepare")).length).toBe(1);
});

test("camera wall opens only by request and starts each selected camera once without input", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, playing: true });
  await page.goto("/cameras");
  await expect(page.getByRole("listitem").filter({ hasText: "Вход" })).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.getByLabel("Поиск камеры")).toBeFocused();
  await page.getByLabel("Поиск камеры").fill("Вход");
  await page.getByRole("button", { name: /Видеостена/ }).click();
  await expect(page.getByLabel("Поиск камер", { exact: true })).toHaveValue("Вход");
  expect(posts).toHaveLength(0);
  const camera = page.locator(".dw-pc").filter({ hasText: "4619" });
  await camera.click();
  await expect.poll(() => posts.filter(p => p.path.endsWith("/stream/start")).length).toBe(1);
  await camera.click();
  const starts = posts.filter(p => p.path.endsWith("/stream/start"));
  expect(starts).toHaveLength(1);
  expect(starts[0].body).toMatchObject({ mode: "camera", source_id: "cam:ip000001", profile: "low", camera_admission_ticket: "opaque-ready" });
  expect(posts.filter(p => p.path.endsWith("/control/lease"))).toHaveLength(1);
  expect(posts.some(p => p.path.includes("/input") || p.path.includes("/scope"))).toBe(false);
  await page.getByTitle("Закрыть стену").click();
  await page.getByText("Продолжить просмотр").click();
  await page.getByTitle("Остановить камеру 4619").click();
  await expect(page.locator(".dw-layout article")).toHaveCount(0);
  expect(posts.filter(p => p.path.includes("/control/lease/11111111-"))).toHaveLength(1);
  expect(posts.filter(p => p.path.endsWith("/stream/stop"))).toHaveLength(0);
  await page.getByTitle("Закрыть стену").click();
  await expect(page.getByLabel("Поиск камеры")).toHaveValue("Вход");
});

test("camera goes straight to tile one without repeating admission, lease or START", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, playing: true });
  await page.getByRole("button", { name: "Начать просмотр", exact: true }).click();
  await expect(page.getByRole("button", { name: "Остановить просмотр" })).toBeVisible();
  await page.getByRole("button", { name: "Видеостена", exact: true }).click();
  const tile = page.locator(".dw-layout article").first();
  await expect(tile).toContainText("4619");
  expect(posts.filter(p => p.path.endsWith("/stream/start"))).toHaveLength(1);
  expect(posts.filter(p => p.path.endsWith("/admission/prepare"))).toHaveLength(1);
  expect(posts.filter(p => p.path.endsWith("/control/lease"))).toHaveLength(1);
  expect(posts.filter(p => p.path.includes("/control/lease/"))).toHaveLength(0);
  await tile.getByTitle("Остановить камеру 4619").click();
  await expect.poll(() => posts.filter(p => p.path.includes("/control/lease/")).length).toBe(1);
});

test("camera wall cancels pending inventory before any admission or lease", async ({ page }) => {
  let gate = Promise.resolve();
  const posts = await cameraPortal(page, { native: true, inventoryGate: () => gate });
  await page.goto("/cameras?wall=1");
  let release!: () => void;
  gate = new Promise<void>(resolve => { release = resolve; });
  const inventory = page.waitForRequest(r => r.url().includes("/inventory"));
  await page.locator(".dw-pc").first().click();
  await inventory;
  await page.getByTitle("Остановить камеру 4619").click();
  await expect(page.locator(".dw-layout article")).toHaveCount(0);
  release();
  await page.waitForLoadState("networkidle");
  expect(posts).toHaveLength(0);
});

test("viewer cannot open an operator wall by URL", async ({ page }) => {
  const posts = await cameraPortal(page, { native: true, viewer: true });
  await page.goto("/cameras?wall=1");
  await expect(page.getByLabel("Поиск камеры")).toBeVisible();
  await expect(page.locator(".dw-stage")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Видеостена/ })).toHaveCount(0);
  expect(posts).toHaveLength(0);
});

test("wall queues four cameras, limits parallel admission and cancels all on exit", async ({ page }) => {
  let gate = Promise.resolve();
  const posts = await cameraPortal(page, { native: true, inventoryGate: () => gate });
  await page.route("**/internal/v1/devices**", route => route.fulfill({ json: {
    items: Array.from({ length: 5 }, (_, i) => ({
      device_id: 710 + i, sn: "fixture-wall-" + i, connection: { last_checked_result: true },
      device_tags: [{ tag: "sys", value: "ESP32" }, { tag: "camera", value: "openipc" }],
    })), pages: 1, total: 5, stats: {},
  } }));
  let inventory = 0;
  page.on("request", r => { if (r.url().includes("/inventory")) inventory++; });
  await page.goto("/cameras?wall=1");
  let release!: () => void;
  gate = new Promise<void>(resolve => { release = resolve; });
  const list = page.locator(".dw-pc");
  await expect(list).toHaveCount(5);
  for (let i = 0; i < 5; i++) await list.nth(i).click();
  await expect(page.locator(".dw-layout article")).toHaveCount(4);
  await expect(page.locator(".dw-note")).toContainText("заняты");
  await expect.poll(() => inventory).toBe(2);
  await page.keyboard.press("2");
  await expect(page.locator("article[data-main=true]")).toContainText("711");
  await page.keyboard.press("0");
  await page.getByTitle("Поменять местами").first().click();
  await page.locator(".dw-picture").nth(2).click();
  await expect(page.locator(".dw-layout article").first()).toContainText("712");
  await page.getByTitle("Остановить камеру 713").click();
  await expect(page.locator(".dw-note")).toHaveCount(0);
  await expect(page.locator(".dw-layout article")).toHaveCount(3);
  await page.getByTitle("Закрыть стену").click();
  await page.getByText("Остановить все").click();
  await expect(page.getByLabel("Поиск камеры")).toBeVisible();
  release();
  await page.waitForLoadState("networkidle");
  expect(inventory).toBe(2);
  expect(posts).toHaveLength(0);
});
