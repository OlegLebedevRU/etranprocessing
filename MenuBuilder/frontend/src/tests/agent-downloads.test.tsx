import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import AgentDownloads from "../components/AgentDownloads";

const registry = "https://l4tools-generic.ar.cloud.ru";
const setup = `${registry}/l4tools/1.13.73/l4setup.exe`;
const zip = `${registry}/l4tools-offline/1.13.73/l4tools-1.13.73-offline.zip`;

function render(sys?: "windows" | "linux" | "esp32", url = setup, version = "1.13.73") {
  return renderToStaticMarkup(
    <AgentDownloads terminal={{ sys, agent_release_url: url, agent_version: version }} />,
  );
}

it("offers the verified kit and checksum alongside setup for Windows and legacy responses", () => {
  for (const html of [render("windows"), render()]) {
    for (const href of [setup, zip, zip + ".sha256"]) expect(html).toContain(`href="${href}"`);
    expect(html).toContain("весь архив");
    expect(html).toContain("Для активации нужен интернет");
    expect(html).toContain('href="/leo4-signing-root.cer"');
    expect(html).toContain("Цифровые подписи");
    expect(html).toContain("Журнал защиты");
    expect(html).toContain("скачивается редко");
    expect(html).toContain("Не запускайте временный файл");
    expect(html).toContain("Активировать сейчас");
    expect(html).toContain("Confirm certificate replacement");
    expect(html).toContain("Оставьте Force reissue выключенным");
    expect(html).toContain("карантин");
    expect(html).toContain("Не отключайте защиту");
  }
});

it("never substitutes a current ZIP for a different version or another distribution", () => {
  const next = setup.replace("1.13.73", "1.13.74");
  for (const html of [render("windows", next, "1.13.74"), render("windows", next)]) {
    expect(html).toContain(next);
    expect(html).not.toContain(".zip");
  }
});

it("omits Windows downloads for unsupported platforms and unpublished releases", () => {
  for (const html of [render("linux"), render("esp32"), render("windows", "")]) {
    expect(html).not.toContain("href=");
    expect(html).not.toContain("l4setup.exe");
  }
});
