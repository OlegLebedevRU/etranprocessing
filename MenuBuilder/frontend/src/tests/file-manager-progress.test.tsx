import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TransferProgress, type Transfer } from "../routes/files/TransferProgress";

function render(patch: Partial<Transfer>) {
  const transfer: Transfer = { name: "test", phase: "Передача", step: 2, kind: "download",
    closing: false, total: 4096, ...patch };
  return renderToStaticMarkup(<TransferProgress transfer={transfer} />);
}

it("reports measured bytes only within the current stage", () => {
  const html = render({ bytes: 2048 });
  expect(html).toContain("С терминала · этап 2 из 4");
  expect(html).toContain("2 КиБ из 4 КиБ");
  expect(html).toContain('value="50"');
  expect(render({ bytes: 4095 })).toContain("99%");
  expect(render({ bytes: 4096 })).toContain("100%");
  expect(render({ kind: "upload", step: 1, bytes: 1024 })).toContain("25%");
});

it("does not simulate progress for signed PUT, empty files, finalization or cancellation", () => {
  const sent = render({ kind: "upload" });
  expect(sent).toContain("На терминал · этап 2 из 4");
  for (const html of [sent, render({ bytes: 0, total: 0 }), render({ step: 4 }),
    render({ closing: true, bytes: 4096 })]) {
    expect(html).toContain("<progress");
    expect(html).not.toContain("value=");
    expect(html).not.toContain("%");
  }
});
