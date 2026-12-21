import { getDevices, type DeviceListItem } from "./devices";
import { listTerminalsSettings, type TerminalSettingsItem } from "./settings";
import { isOpenIpcCamera } from "../utils/cameraState";
import { selectableDevices } from "../utils/terminalPresentation";

type DirectoryMode = "desktop" | "camera" | "console" | "files";

// The settings API accepts up to 100 clauses and 1024 characters per filter.
function deviceFilters(ids: number[]) {
  const filters: string[] = [];
  let batch = "";
  let count = 0;
  for (const id of new Set(ids)) {
    if (!Number.isInteger(id) || id < 1 || id > 2147483647) continue;
    const value = String(id);
    if (count === 100 || batch.length + 1 + value.length > 1024) {
      filters.push(batch);
      batch = "";
      count = 0;
    }
    batch += (batch ? "," : "") + value;
    count++;
  }
  if (batch) filters.push(batch);
  return filters;
}

export async function loadDeviceDirectory(
  org: number, mode: DirectoryMode, signal: AbortSignal, target?: number,
) {
  signal.throwIfAborted();
  const readPage = (page: number) => getDevices(org, {
    page, size: target ? 1 : 100, deviceId: target,
  }, signal);
  const first = await readPage(1);
  const items = [...first.items];
  // Bound concurrency even when the provider reports many pages.
  for (let page = 2; !target && page <= first.pages; page += 3) {
    signal.throwIfAborted();
    const count = Math.min(3, first.pages - page + 1);
    const pages = await Promise.all(Array.from({ length: count }, (_, i) => readPage(page + i)));
    for (const result of pages) items.push(...result.items);
  }

  signal.throwIfAborted();
  const candidates = items.filter(device => {
    if (target) return device.device_id === target;
    if (mode === "files") return device.status === "online";
    if (mode === "camera") return isOpenIpcCamera(device);
    if (mode === "desktop") return device.tags.some(t =>
      (t.tag === "sys" && t.value === "windows") || (t.tag === "desktop" && t.value === "l4desk")
    );
    return true;
  });
  const settings = new Map<number, TerminalSettingsItem>();
  const filters = deviceFilters(candidates.map(item => item.device_id));
  for (let start = 0; start < filters.length; start += 3) {
    signal.throwIfAborted();
    try {
      const results = await Promise.all(filters.slice(start, start + 3).map(device_filter =>
        listTerminalsSettings({ org_id: org, device_filter, page_size: 100 }, signal)));
      for (const result of results) {
        for (const terminal of result.items) settings.set(terminal.device_id, terminal);
      }
    } catch (error: any) {
      // Camera viewers can lack settings permission. Keep the existing provider-only view.
      if (mode !== "camera" || error?.response?.status !== 403) throw error;
      settings.clear();
      break;
    }
  }

  let devices: DeviceListItem[];
  if (mode === "camera") devices = candidates;
  else if (target) devices = candidates.filter(item => settings.has(item.device_id));
  else devices = selectableDevices(candidates, [...settings.values()]);
  return { devices, settings };
}
