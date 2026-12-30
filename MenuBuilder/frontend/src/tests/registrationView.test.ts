import { afterEach, expect, it, vi } from "vitest";
import { watchRegistrationView } from "../utils/registrationView";

afterEach(() => { vi.unstubAllGlobals(); });

it("counts a visible mount once without personal data, also after StrictMode remount", () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  const send = vi.fn().mockResolvedValue({});
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("fetch", send);
  const sent = { current: false };
  watchRegistrationView(sent)?.();
  watchRegistrationView(sent);
  expect(send).not.toHaveBeenCalled();
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  watchRegistrationView(sent);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith("/registration-view.txt", {
    credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
    mode: "same-origin", keepalive: true,
  });
  watchRegistrationView({ current: false });
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([{ doNotTrack: "1" }, { globalPrivacyControl: true }])("honours %o", prefs => {
  vi.stubGlobal("navigator", prefs);
  vi.stubGlobal("fetch", vi.fn());
  watchRegistrationView({ current: false });
  expect(fetch).not.toHaveBeenCalled();
});
