import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import AgentDownloads from "../components/AgentDownloads";

it("shows the digest of the single public CA certificate served by the portal", () => {
  const der = readFileSync("public/leo4-signing-root.cer");
  const root = new X509Certificate(der);
  expect(root.ca).toBe(true);
  expect(root.raw.equals(der)).toBe(true);
  expect(root.verify(root.publicKey)).toBe(true);
  const terminal = { sys: "windows", agent_release_url: "https://example.org/l4setup.exe" };
  const html = renderToStaticMarkup(createElement(AgentDownloads, { terminal }));
  expect(html).toContain(createHash("sha256").update(der).digest("hex").toUpperCase());
});
