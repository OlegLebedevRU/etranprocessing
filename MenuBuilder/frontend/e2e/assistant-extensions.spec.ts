import { expect, test, type Page } from "@playwright/test";

async function setup(page: Page, classic: boolean) {
  const calls: Array<{extension_id:string | null; thread:string;prompt:string}> = [];
  const paths: string[] = [];
  await page.routeWebSocket("**/api/**", socket => socket.onMessage(() => {}));
  await page.route("**/api/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    let json: unknown = {};
    if (path === "/api/auth/me") json = {
      username:"fixture",org_id:41,role_id:classic?3:5,role:classic?"user":"l4desk_owner",
      site_mode:classic?"classic":"l4desk",permissions:[],timezone:"UTC",
    };
    const device = {device_id:773,sn:"test-773",is_active:true};
    if (path === "/api/internal/v1/devices/") json = {pages:1,total:1,items:[{
      ...device, connection:{last_checked_result:true},device_tags:[{tag:"sys",value:"windows"}],
    }]};
    if (path === "/api/settings/terminals") json = {items:[device]};
    if (req.method() === "POST") paths.push(path);
    if (path === "/api/ai/devices/773") {
      if (req.method() === "GET") json = {enabled:true,classic,turns:[],extensions:[{
        id:"platerra_terminal",title:"PlaterraTerminal",version:1,
        description:"Платежи, инкассации, баланс, лицензия, меню и просмотр custom",
        functions:classic?["config","payments"]:[],examples:["Платежи за вчера"],
        denial:classic?null:"Требуется доступ Classic",
      }]};
      else {
        const body = req.postDataJSON();
        calls.push(body);
        json = {...body,started:"2026-12-29T10:00:00Z",actions:[],archived:false,extension_version:1,answer:"Ответ портала"};
      }
    }
    await route.fulfill({json});
  });
  await page.goto("/assistant?device_id=773");
  return {calls,paths};
}

test("Classic starts in base, selects explicitly and closes a separate branch", async ({page}) => {
  const {calls,paths} = await setup(page,true);
  const input = page.getByLabel("Сообщение",{exact:true});
  await expect(page.getByText("Конфигурация",{exact:true})).toHaveCount(0);
  await input.fill("Диски");
  await input.press("Enter");
  await expect(page.getByText("Ответ портала")).toBeVisible();
  expect(calls[0].extension_id).toBeNull();
  await input.fill("@PlaterraTerminal Платежи");
  await input.press("Enter");
  const disconnect = page.getByRole("button",{name:"Отключить PlaterraTerminal"});
  await expect(disconnect).toBeEnabled();
  expect(calls[1]).toMatchObject({extension_id:"platerra_terminal",prompt:"Платежи"});
  expect(calls[1].thread).not.toBe(calls[0].thread);
  await expect(page.locator(".ai-question")).toHaveText("Платежи");
  await input.fill("А за вчера?");
  await input.press("Enter");
  await expect(disconnect).toBeEnabled();
  expect(calls[2].thread).toBe(calls[1].thread);
  await disconnect.click();
  await expect(disconnect).toHaveCount(0);
  expect(paths.at(-1)).toBe("/api/ai/devices/773/threads/"+calls[1].thread+"/close");
  await page.getByLabel("История диалогов").selectOption(calls[1].thread);
  await expect(page.getByText("Архив · только чтение")).toBeVisible();
  await expect(input).toHaveCount(0);
  await page.getByText("Начать новый диалог").click();
  await page.getByRole("button",{name:"Расширения"}).click();
  await page.getByText("@PlaterraTerminal").click();
  await expect(disconnect).toBeVisible();
  await expect(page.getByText("Конфигурация",{exact:true})).toBeVisible();
  expect(paths).toHaveLength(4);
});

test("restricted mobile catalog never posts a denied mention", async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  const {paths} = await setup(page,false);
  const input = page.getByLabel("Сообщение",{exact:true});
  await input.fill("@PlaterraTerminal Меню");
  await expect(page.locator(".ai-catalog button")).toBeDisabled();
  await input.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Требуется доступ Classic");
  expect(paths).toEqual([]);
  expect(await page.evaluate(()=>document.body.scrollWidth <= innerWidth)).toBeTruthy();
});
