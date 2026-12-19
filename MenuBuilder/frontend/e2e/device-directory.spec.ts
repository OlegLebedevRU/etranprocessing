import { expect, test, type Page } from "@playwright/test";

async function directory(page: Page) {
  const reads: string[] = [];
  const writes: string[] = [];
  const inventory: string[] = [];
  const ids = [6008, 6077, 6103];
  await page.routeWebSocket("**/api/**", socket => socket.onMessage(() => {}));
  await page.route("**/api/**", async route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (request.method() === "POST") writes.push(pathname);
    let json: unknown = {};
    if (pathname === "/api/auth/me") json = {
      username: "fixture", org_id: 339, role_id: 3, role: "user", site_mode: "classic",
      permissions: ["video:view"], timezone: "UTC",
    };
    if (pathname === "/api/internal/v1/devices/") {
      reads.push("devices");
      json = { pages: 1, total: ids.length, items: ids.map(device_id => ({
        device_id, sn: "fixture-" + device_id, connection: { last_checked_result: true },
        device_tags: [{ tag: "sys", value: "windows" }],
      })) };
    }
    if (pathname === "/api/settings/terminals") {
      reads.push(searchParams.get("device_filter") || "unfiltered");
      json = { items: ids.map(device_id => ({ device_id, id: device_id, is_active: device_id !== 6103 })) };
    }
    if (pathname.endsWith("/inventory")) {
      inventory.push(pathname);
      json = { displays: [], cameras: [] };
    }
    await route.fulfill({ json });
  });
  return { reads, writes, inventory };
}

test("video expands, switches and collapses without downloading the directory again", async ({ page }) => {
  const { reads, writes, inventory } = await directory(page);
  await page.goto("/video?device_id=6008");
  const tree = page.getByRole("tree");
  await expect(page.getByText("Нет доступных источников")).toBeVisible();
  await expect(tree.getByText("6103")).toHaveCount(0);
  for (const id of [6077, 6008, 6077]) {
    await tree.getByText(String(id), { exact: true }).click();
    await expect(page).toHaveURL(new RegExp("device_id=" + id));
    await expect.poll(() => inventory.at(-1)).toContain("/" + id + "/");
    await page.getByRole("button", { name: "Обзор парка" }).click();
    await expect(page).toHaveURL(/\/video$/);
  }
  expect(reads).toEqual(["devices", "6008,6077,6103"]);
  expect(inventory).toHaveLength(4);
  expect(writes).toEqual([]);
  await page.getByRole("button", { name: "Обновить список" }).click();
  await expect.poll(() => reads.length).toBe(4);
});

test("console selection and browser history reuse the authorized list", async ({ page }) => {
  const { reads } = await directory(page);
  await page.goto("/console?device_id=6008");
  await page.locator(".ant-select").filter({ hasText: "6008" }).click();
  await page.locator(".ant-select-item-option").filter({ hasText: "6077" }).click();
  await expect(page).toHaveURL(/device_id=6077/);
  await page.goBack();
  await expect(page.locator(".ant-select").filter({ hasText: "6008" })).toBeVisible();
  expect(reads).toEqual(["devices", "6008,6077,6103"]);
});
