import { test, expect, type Page } from "@playwright/test";

async function portal(page: Page, profile: "classic" | "l4desk", available = true, conflict = false) {
  await page.addInitScript(() => Object.defineProperty(window, "showSaveFilePicker", { value: undefined, configurable: true }));
  const calls: Array<{path: string; method: string; body: any}> = [];
  const operations = new Map<string, any>();
  const fixtures = [10, 11];
  const lease = (id: string) => `22222222-2222-4222-8222-${id.padStart(12, "0")}`;
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const body = request.postData() ? request.postDataJSON() : null;
    calls.push({ path, method: request.method(), body });
    let data: any = {};
    if (path === "/api/auth/me") data = { username: "fixture", org_id: 7, role_id: 3, is_superuser: false, site_mode: "both", timezone: "UTC", permissions: ["*"], session_id: "fixture-browser" };
    if (path === "/api/admin/tenants/available") data = [];
    if (path === "/api/settings/terminals") data = { items: fixtures.map(id => ({ id, device_id: id, sn: `fixture${id}`, is_active: true, address: "ул. Тестовая, 15, помещение 10" })), total_count: 2 };
    if (path.includes("/internal/v1/devices")) data = { items: fixtures.map(id => ({ id, device_id: id, sn: `fixture${id}`, device_tags: [], connection: { device_id: id, last_checked_result: true, svc_connect: true, is_svc_available: true } })), pages: 1, total: 2 };
    if (path.endsWith("/readiness")) data = { state: available ? "ready" : "incompatible", available, compatible: available, mqtt_available: true, write_available: true, capabilities: ["fs.mqtt_navigation", "fs.write_user"], server_time: new Date().toISOString(), valid_until: new Date(Date.now() + 45000).toISOString(), missing_capabilities: [] };
    if (path.endsWith("/readiness-probes")) data = { request_id: body.request_id, state: available ? "ready" : "incompatible", available, compatible: available, mqtt_available: true, write_available: true, capabilities: ["fs.readiness_on_demand"], server_time: new Date().toISOString(), missing_capabilities: [] };
    if (path.endsWith("/sessions") && request.method() === "POST") {
      if (conflict) { await route.fulfill({ status: 409, json: { detail: { code: "lease_taken", scope: "console" } } }); return; }
      data = { lease_id: lease(path.split("/").at(-2)!), expires_at: new Date(Date.now() + 60000).toISOString() };
    }
    if (path.includes("/operations/22222222")) data = { id: path.split("/").pop(), kind: "session", state: "active", roots: ["C:\\", "D:\\"], entries: [] };
    if (path.endsWith("/navigation")) data = { state: "completed", entries: [{ name: "Reports", directory: true, size_bytes: 0 }, { name: "report.txt", directory: false, size_bytes: 3 }], has_more: false };
    if (path.endsWith("/signals")) data = { retry_after_sec: 0, expires_at: new Date().toISOString() };
    if (path.endsWith("/operations") && request.method() === "POST") { operations.set(body.id, body); data = { ...body, state: "created" }; }
    if (path.includes("/operations/") && !path.includes("/operations/22222222")) data = { ...(operations.get(path.split("/").pop()!) || {}), state: "completed", entries: [] };
    await route.fulfill({ json: data });
  });
  await page.goto(`/files?profile=${profile}`);
  await expect(page.getByRole("tree").getByText("10", { exact: true })).toBeVisible();
  return calls;
}
async function openDisk(page: Page, id = 10) {
  await page.getByRole("tree").getByText(String(id), { exact: true }).click();
  await expect(page.getByText("Монопольный сеанс", { exact: true })).toBeVisible();
  await page.getByRole("tree").getByText("C:\\", { exact: true }).click();
  await expect(page.getByText("report.txt", { exact: true })).toBeVisible();
}

for (const profile of ["classic", "l4desk"] as const) test(`Explorer starts at fleet home without a lease in ${profile}`, async ({ page }) => {
  const calls = await portal(page, profile);
  await expect(page.getByRole("tree").getByText("Обзор парка")).toBeVisible();
  expect(calls.some(call => call.method === "POST")).toBe(false);
  await openDisk(page);
  expect(calls.some(call => call.path.endsWith("/navigation"))).toBe(true);
  expect(calls.some(call => call.path.endsWith("/operations") && call.body?.kind === "list")).toBe(false);
  await page.getByRole("row", { name: /Reports/ }).dblclick();
  await expect(page.getByRole("textbox", { name: "Путь к каталогу" })).toHaveValue("C:\\Reports");
  await page.getByRole("button", { name: "Вверх", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Путь к каталогу" })).toHaveValue("C:\\");
  const loads = calls.filter(call => call.path === "/api/settings/terminals").length;
  await page.getByRole("tree").getByText("Обзор парка").click();
  await expect(page.getByText("Монопольный сеанс", { exact: true })).toHaveCount(0);
  await expect.poll(() => calls.filter(call => call.path === "/api/settings/terminals").length).toBeGreaterThan(loads);
  expect(calls.filter(call => call.body?.action === "stop")).toHaveLength(1);
  expect(calls.filter(call => call.path.endsWith("/sessions") && call.method === "POST")).toHaveLength(1);
});

test("incompatible agent is inspected without acquiring a lease", async ({ page }) => {
  const calls = await portal(page, "classic", false);
  await page.getByRole("tree").getByText("10", { exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Требуется обновление агента");
  expect(calls.filter(call => call.path.endsWith("/readiness-probes"))).toHaveLength(1);
  expect(calls.some(call => call.path.endsWith("/sessions") && call.method === "POST")).toBe(false);
});

test("idle fleet has no readiness fan-out over ten minutes", async ({ page }) => {
  await page.clock.install();
  const calls = await portal(page, "l4desk");
  await page.clock.fastForward("10:00");
  expect(calls.filter(call => /readiness|sessions|operations/.test(call.path))).toHaveLength(0);
});

test("explicit selection probes only its terminal and binds proof to start", async ({ page }) => {
  const calls = await portal(page, "classic");
  await openDisk(page, 10);
  const probes = calls.filter(call => call.path.endsWith("/readiness-probes"));
  expect(probes).toHaveLength(1);
  expect(probes[0].path).toContain("/devices/10/");
  const start = calls.find(call => call.path.endsWith("/sessions") && call.method === "POST")!;
  expect(start.body.readiness_probe_id).toBe(probes[0].body.request_id);
  expect(calls.some(call => call.path.endsWith("/readiness"))).toBe(false);
});

test("console conflict never creates a file operation", async ({ page }) => {
  const calls = await portal(page, "l4desk", true, true);
  await page.getByRole("tree").getByText("10", { exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Терминал занят: консоль");
  expect(calls.some(call => call.path.endsWith("/navigation"))).toBe(false);
});

test("terminal switch waits for previous close and drain", async ({ page }) => {
  const calls = await portal(page, "l4desk");
  await openDisk(page);
  await page.route("**/api/file-manager/v1/devices/10/sessions/*/signals", async route => {
    calls.push({ path: "close10", method: "POST", body: route.request().postDataJSON() });
    await route.fulfill({ json: { retry_after_sec: 2, expires_at: new Date().toISOString() } });
  });
  await page.getByRole("tree").getByText("11", { exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Завершаем сеанс");
  expect(calls.some(call => call.path.endsWith("/devices/11/sessions"))).toBe(false);
  await expect(page.getByText("Монопольный сеанс", { exact: true })).toBeVisible({ timeout: 5000 });
  expect(calls.findIndex(call => call.path === "close10")).toBeLessThan(calls.findIndex(call => call.path.endsWith("/devices/11/sessions")));
});

test("domain navigation failure is preserved, not replaced with connection lost", async ({ page }) => {
  await portal(page, "classic"); await openDisk(page);
  await page.route("**/navigation", route => route.fulfill({ json: { state: "failed", error_code: "fm_path_or_session_failed" } }));
  await page.getByRole("row", { name: /Reports/ }).dblclick();
  await expect(page.getByRole("alert")).toContainText("Не удалось открыть путь");
  await expect(page.getByText("Связь потеряна", { exact: false })).toHaveCount(0);
});

test("modal transfer blocks navigation and corrupt S3 data closes exactly once", async ({ page }) => {
  const calls = await portal(page, "classic"); await openDisk(page);
  let release: () => void = () => {};
  const pending = new Promise<void>(resolve => { release = resolve; });
  let storageHeaders: Record<string, string> = {};
  await page.route("https://storage.example.invalid/**", async route => {
    storageHeaders = await route.request().allHeaders(); await pending;
    await route.fulfill({ body: "bad", headers: { "Access-Control-Allow-Origin": "*" } });
  });
  await page.route("**/api/file-manager/v1/devices/10/operations/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes("22222222")) { await route.fallback(); return; }
    if (path.endsWith("/download")) { await route.fulfill({ json: { url: "https://storage.example.invalid/object", headers: {}, size_bytes: 3, sha256: "0".repeat(64) } }); return; }
    await route.fulfill({ json: { state: "verifying", size_bytes: 3, sha256: "0".repeat(64) } });
  });
  await page.getByRole("button", { name: "Скачать", exact: false }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Вверх", exact: true })).toBeDisabled();
  expect(calls.filter(call => call.path.endsWith("/sessions") && call.method === "POST")).toHaveLength(1);
  release();
  await expect(page.getByRole("dialog")).toContainText("Операция остановлена");
  expect(storageHeaders.authorization).toBeUndefined(); expect(storageHeaders.cookie).toBeUndefined();
  expect(calls.filter(call => call.body?.action === "cancel")).toHaveLength(1);
  expect(calls.filter(call => call.body?.action === "stop")).toHaveLength(0);
  await page.getByRole("button", { name: "Понятно" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});


test("save picker cancellation sends no transfer and keeps session usable", async ({ page }) => {
  const calls = await portal(page, "l4desk"); await openDisk(page);
  await expect(page.getByRole("row", { name: /Reports/ })).toHaveCSS("cursor", "pointer");
  await page.evaluate(() => Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: async () => { throw new DOMException("Cancelled", "AbortError"); } }));
  await page.getByRole("button", { name: "Скачать", exact: false }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("Скачивание отменено");
  expect(calls.some(call => call.path.endsWith("/operations") && call.method === "POST")).toBe(false);
  await expect(page.getByText("Монопольный сеанс", { exact: true })).toBeVisible();
});


for (const mode of ["picker", "blocked", "unsupported"] as const) test(`verified download saves with ${mode}`, async ({ page }) => {
  await portal(page, "l4desk"); await openDisk(page);
  await page.evaluate(mode => {
    const state = window as any;
    state.saved = ""; state.saveClosed = false;
    if (mode === "picker") Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: async () => ({ createWritable: async () => ({ write: async (blob: Blob) => { state.saved = await blob.text(); }, close: async () => { state.saveClosed = true; }, abort: async () => {} }) }) });
    if (mode === "blocked") Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: async () => { throw new DOMException("Blocked", "SecurityError"); } });
  }, mode);
  const sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  await page.route("https://storage.example.invalid/**", route => route.fulfill({ body: "abc", headers: { "Access-Control-Allow-Origin": "*" } }));
  await page.route("**/api/file-manager/v1/devices/10/operations/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.includes("22222222")) { await route.fallback(); return; }
    if (path.endsWith("/download")) { await route.fulfill({ json: { url: "https://storage.example.invalid/object", headers: {}, size_bytes: 3, sha256: sha } }); return; }
    await route.fulfill({ json: { state: "verifying", size_bytes: 3, sha256: sha } });
  });
  const download = mode === "picker" ? undefined : page.waitForEvent("download");
  await page.getByRole("button", { name: "Скачать", exact: false }).click();
  await expect(page.getByRole("status")).toHaveText("Файл проверен и передан");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  if (mode === "picker") expect(await page.evaluate(() => ({ saved: (window as any).saved, closed: (window as any).saveClosed }))).toEqual({ saved: "abc", closed: true });
  else { const file = await download!; expect(file.suggestedFilename()).toBe("report.txt"); expect(await file.failure()).toBeNull(); }
});

test("page filter, sorting and keyboard do not dispatch RPC; history restores the page", async ({ page }) => {
  const calls = await portal(page, "l4desk");
  const navigation: number[] = [];
  await page.route("**/navigation", async route => {
    const { offset } = route.request().postDataJSON();
    navigation.push(offset);
    await route.fulfill({ json: { state: "completed", has_more: !offset, entries: [
      { name: "Reports", directory: true, size_bytes: 0 },
      { name: "report.txt", directory: false, size_bytes: 3 },
      { name: "notes.txt", directory: false, size_bytes: 1 },
    ] } });
  });
  await openDisk(page);
  await page.getByRole("button", { name: "Следующая страница" }).click();
  await expect(page.getByRole("button", { name: "Предыдущая страница" })).toBeEnabled();
  await page.keyboard.press("Control+f");
  const filter = page.getByLabel("Фильтр на странице");
  await expect(filter).toBeFocused();
  await filter.fill("NOTES");
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await filter.clear();
  await page.getByRole("columnheader", { name: /Размер/ }).click();
  await expect(page.locator("tbody tr").nth(1)).toContainText("notes.txt");
  await page.locator("tbody tr").first().press("ArrowDown");
  await expect(page.locator("tbody tr").nth(1)).toBeFocused();
  expect(navigation).toEqual([0, 64]);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Путь к каталогу")).toHaveValue("C:\\Reports");
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(page.getByLabel("Путь к каталогу")).toHaveValue("C:\\");
  expect(navigation).toEqual([0, 64, 0, 64]);
  await page.keyboard.press("Alt+ArrowRight");
  await expect(page.getByLabel("Путь к каталогу")).toHaveValue("C:\\Reports");
  await page.getByRole("navigation", { name: "Каталоги" }).getByTitle("C:\\", { exact: true }).click();
  await expect(page.getByLabel("Путь к каталогу")).toHaveValue("C:\\");
  expect(calls.filter(call => call.path.endsWith("/readiness-probes"))).toHaveLength(1);
});

test("compact layout, read-only drive and safe manual path", async ({ page }) => {
  const calls = await portal(page, "classic");
  await page.route("**/readiness-probes", route => route.fulfill({ json: {
    request_id: route.request().postDataJSON().request_id, available: true, state: "ready", write_available: false,
  } }));
  await page.setViewportSize({ width: 390, height: 780 });
  await page.keyboard.press("Control+k");
  const query = page.getByLabel("Поиск терминала");
  await expect(query).toBeFocused();
  await query.fill("fixture10");
  await query.press("Enter");
  await page.getByRole("button", { name: "C:\\", exact: true }).click();
  await expect(page.getByRole("button", { name: "Загрузить файл" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Скачать" })).toBeInViewport();
  await page.getByTitle("На весь экран").click();
  await expect(page.locator(".fm")).toHaveAttribute("data-full", "true");
  expect(await page.locator(".fm-scroll").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator(".fm")).toHaveAttribute("data-full", "false");
  await page.getByLabel("Путь к каталогу").fill("E:\\outside");
  await page.getByLabel("Путь к каталогу").press("Enter");
  await expect(page.getByRole("alert")).toContainText("вне доступных");
  expect(calls.filter(call => call.path.endsWith("/navigation"))).toHaveLength(1);
});

test("console reuses terminal search without starting a lease", async ({ page }) => {
  const calls = await portal(page, "classic");
  await page.goto("/console");
  await page.keyboard.press("Control+k");
  const query = page.getByLabel("Поиск терминала");
  await query.fill("fixture11");
  await query.press("Enter");
  await expect(page).toHaveURL(/device_id=11/);
  expect(calls.some(call => call.path.endsWith("/sessions"))).toBe(false);
});


test("confirmed upload followed by failed listing releases modal and never replays upload", async ({ page }) => {
  const calls = await portal(page, "l4desk");
  await openDisk(page);
  let writes = 0;
  await page.route("**/navigation", route => route.fulfill({ json: { state: "failed" } }));
  await page.route("**/operations/*/manifest", route => route.fulfill({ json: {
    url: "https://storage.example.invalid/upload", headers: {},
  } }));
  await page.route("https://storage.example.invalid/**", async route => {
    if (route.request().method() === "PUT") writes++;
    await route.fulfill({ body: "", headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "PUT" } });
  });
  await page.locator('.fm input[type="file"]').setInputFiles({ name: "test.txt", mimeType: "text/plain", buffer: Buffer.from("abc") });
  await expect(page.getByRole("alert")).toContainText("Файл записан");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(writes).toBe(1);
  expect(calls.filter(call => call.body?.action === "stop")).toHaveLength(1);
  expect(calls.filter(call => call.body?.action === "cancel")).toHaveLength(0);
  await expect(page.getByRole("tree").getByText("C:\\")).toHaveCount(0);
  await page.getByRole("tree").getByText("11", { exact: true }).click();
  await expect(page.getByText("Монопольный сеанс", { exact: true })).toBeVisible();
});

test("active session verifies renewals without reloading the fleet", async ({ page }) => {
  await page.clock.install();
  const calls = await portal(page, "l4desk");
  await openDisk(page);
  const inventories = () => calls.filter(c => c.path === "/api/settings/terminals").length;
  const before = inventories();
  let snapshots = 0;
  await page.route("**/operations/22222222*", async route => {
    snapshots++;
    await route.fulfill({ json: { state: "active", applied_expires_at: new Date(Date.now() + 120000).toISOString() } });
  });
  for (let i = 1; i <= 6; i++) {
    await page.clock.fastForward(15001);
    await expect.poll(() => snapshots).toBe(i);
  }
  expect(inventories()).toBe(before);
  expect(calls.filter(c => c.body?.action === "renew")).toHaveLength(6);
  expect(calls.filter(c => c.path.endsWith("/readiness-probes"))).toHaveLength(1);
  await page.getByRole("button", { name: "Завершить сеанс" }).click();
  await expect.poll(inventories).toBeGreaterThan(before);
});
