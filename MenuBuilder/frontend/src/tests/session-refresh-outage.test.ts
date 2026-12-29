import axios from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import client from "../api/client";
import { notifySessionEvent } from "../api/session";

vi.mock("../api/session", () => ({ notifySessionEvent: vi.fn(), scheduleRefresh: vi.fn() }));
vi.mock("../utils/pcSessions", () => ({ refreshPcTime: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("refresh failure", () => {
  it.each([401, 503, 504, undefined])("only broadcasts logout on rejection, status %s", async status => {
    const location = { pathname: "/assistant", href: "/assistant" };
    const removeItem = vi.fn();
    vi.stubGlobal("window", { location });
    vi.stubGlobal("localStorage", { removeItem });
    const error = status ? { response: { status } } : new Error("offline");
    vi.spyOn(axios, "post").mockRejectedValueOnce(error);
    await expect(client.get("/auth/me", {
      adapter: async config => { throw { config, response: { status: 401 } }; },
    })).rejects.toBe(error);
    expect(notifySessionEvent).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    expect(removeItem).toHaveBeenCalledTimes(status === 401 ? 2 : 0);
    expect(location.href).toBe(status === 401 ? "/login" : "/assistant");
  });
});
