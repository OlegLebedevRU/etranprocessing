import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadDeviceDirectory } from "../api/deviceDirectory";
import { getDevices } from "../api/devices";
import { listTerminalsSettings } from "../api/settings";

vi.mock("../api/devices", () => ({ getDevices: vi.fn() }));
vi.mock("../api/settings", () => ({ listTerminalsSettings: vi.fn() }));

const device = (device_id: number, status = "online") => ({
  device_id, status, tags: [{ tag: "sys", value: "windows" }],
});
const signal = new AbortController().signal;
beforeEach(() => vi.resetAllMocks());

describe("device directory", () => {
  it("allows explicit desktop publishers without reclassifying the OS or losing camera visibility", async () => {
    const camera = { tag: "camera", value: "openipc" };
    const screen = { tag: "desktop", value: "l4desk" };
    vi.mocked(getDevices).mockResolvedValue({ pages: 1, items: [
      device(1), { ...device(2), tags: [camera, screen] }, { ...device(3), tags: [camera] },
      { ...device(4), tags: [screen] },
    ] } as any);
    vi.mocked(listTerminalsSettings).mockResolvedValue({
      items: [1, 2, 3, 4].map(device_id => ({ device_id, is_active: true, user_disabled: device_id === 4 })),
    } as any);
    expect((await loadDeviceDirectory(1, "desktop", signal)).devices.map(d => d.device_id)).toEqual([1, 2]);
    expect((await loadDeviceDirectory(1, "camera", signal)).devices.map(d => d.device_id)).toEqual([2, 3]);
  });


  it("limits settings to candidates, respects both filter bounds and keeps portal visibility", async () => {
    const ids = Array.from({ length: 205 }, (_, i) => 1000000000 + i);
    vi.mocked(getDevices).mockImplementation(async (_, options) => {
      const start = ((options?.page ?? 1) - 1) * 100;
      return { pages: 3, items: ids.slice(start, start + 100).map(id => device(id)) } as any;
    });
    const requested: number[] = [];
    vi.mocked(listTerminalsSettings).mockImplementation(async (params, abort) => {
      expect(abort).toBe(signal);
      expect(params).toMatchObject({ org_id: 339, page_size: 100 });
      const filter = (params as { device_filter: string }).device_filter;
      expect(filter.length).toBeLessThanOrEqual(1024);
      const batch = filter.split(",").map(Number);
      expect(batch.length).toBeLessThanOrEqual(100);
      requested.push(...batch);
      return { items: batch.filter(id => id !== ids[0]).map(id => ({
        device_id: id, is_active: id !== ids[1], user_disabled: id === ids[2],
      })) } as any;
    });
    const result = await loadDeviceDirectory(339, "desktop", signal);
    expect(getDevices).toHaveBeenCalledTimes(3);
    expect(requested).toEqual(ids);
    expect(result.devices.map(d => d.device_id)).toEqual(ids.slice(3));
  });

  it("skips settings for an empty online file tree and scopes a direct link", async () => {
    vi.mocked(getDevices).mockResolvedValue({ items: [device(7, "offline"), device(8, "offline")], pages: 1 } as any);
    expect((await loadDeviceDirectory(1, "files", signal)).devices).toEqual([]);
    expect(listTerminalsSettings).not.toHaveBeenCalled();
    vi.mocked(listTerminalsSettings).mockResolvedValue({ items: [{ device_id: 7 }] } as any);
    const result = await loadDeviceDirectory(1, "files", signal, 7);
    expect(listTerminalsSettings).toHaveBeenCalledWith(expect.objectContaining({ device_filter: "7" }), signal);
    expect(result.devices.map(d => d.device_id)).toEqual([7]);
  });

  it("tolerates missing settings permission only for camera viewers", async () => {
    vi.mocked(getDevices).mockResolvedValue({ items: [device(7), {
      ...device(8), tags: [{ tag: "camera", value: "openipc" }],
    }], pages: 1 } as any);
    const error = { response: { status: 403 } };
    vi.mocked(listTerminalsSettings).mockRejectedValue(error);
    expect((await loadDeviceDirectory(1, "camera", signal)).devices.map(d => d.device_id)).toEqual([8]);
    await expect(loadDeviceDirectory(1, "console", signal)).rejects.toBe(error);
    await expect(loadDeviceDirectory(1, "desktop", signal)).rejects.toBe(error);
  });

  it("stops before the next page when the tenant changes", async () => {
    const controller = new AbortController();
    vi.mocked(getDevices).mockImplementation(async () => {
      controller.abort();
      return { items: [device(7)], pages: 5 } as any;
    });
    await expect(loadDeviceDirectory(1, "desktop", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(getDevices).toHaveBeenCalledTimes(1);
    expect(listTerminalsSettings).not.toHaveBeenCalled();
  });
});
