import { fmApi, fmStorage, type FmEntry } from "../../api/fileManager";
import { ConsoleSession } from "../../utils/consoleSession";
import { fmJoin, fmWithinRoot } from "../files/navigation";
import { waitForFileState } from "../files/session";

export const roots = ["C", "D"].flatMap(drive =>
  ["platerra", "postomat"].map(folder => drive + ":\\" + folder + "\\custom")
);
const limit = 32 * 1024;
export function permitted(entry: FmEntry) {
  return !entry.directory && Number.isSafeInteger(entry.size_bytes) && entry.size_bytes > 0 &&
    entry.size_bytes <= limit && /^[\p{L}\d_ -][\p{L}\d_. -]{0,180}\.(xml|config|txt)$/iu.test(entry.name) &&
    !/^(?:con|nul|prn|aux|com\d|lpt\d)\s*\./i.test(entry.name);
}

export function decodeConfig(bytes: Uint8Array) {
  const bom = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" :
    bytes[0] === 254 && bytes[1] === 255 ? "utf-16be" : "utf-8";
  let text: string;
  try { text = new TextDecoder(bom, { fatal: true }).decode(bytes); }
  catch {
    if (bom !== "utf-8") throw Error("encoding");
    text = new TextDecoder("windows-1251", { fatal: true }).decode(bytes);
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) throw Error("binary");
  // This preview stays in the browser. Do not copy it into chat history or the model prompt.
  return text.replace(/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/gi, "•••")
    .replace(/<(password|secret|token|key|connectionstring)\b[^>]*>[\s\S]*?<\/\1>/gi, "•••")
    .split(/\r?\n/).map(line => /passw|pwd|token|secret|api.?key|private|connectionstring|пароль|authorization|:\/\/[^/\s]+@/i.test(line) ? "•••" : line).join("\n");
}

// Short read-only sessions use the existing FM authorization, roots and integrity checks.
export async function inspectConfig(device: number, root: string, parent: AbortSignal, target?: string) {
  if (!roots.includes(root)) throw Error("root");
  const view = crypto.randomUUID();
  const signal = AbortSignal.any([parent, AbortSignal.timeout(42000)]);
  const api = fmApi(device, view, signal);
  const proof = await api.probe(crypto.randomUUID());
  if (!proof.available) throw Error("offline");
  signal.throwIfAborted();
  const { lease_id } = await fmApi(device, view).start(proof.request_id);
  let operation: string | undefined;
  try {
    const active = await waitForFileState(api, lease_id, signal, "active", 10000);
    if (!fmWithinRoot(root, active.roots ?? [])) throw Error("root");
    const page = await api.navigate(lease_id, root);
    if (page.state !== "completed") throw Error("directory");
    const files = page.entries.filter(permitted);
    if (!target) return { files, more: page.has_more };
    const file = files.find(item => item.name === target);
    if (!file) throw Error("file changed");
    operation = (await api.create(lease_id, "download", fmJoin(root, file.name))).id;
    const source = await waitForFileState(api, operation, signal, "verifying");
    if (source.size_bytes !== file.size_bytes || !source.sha256) throw Error("file changed");
    const grant = await api.download(operation);
    const reader = (await fmStorage(grant, signal)).body?.getReader();
    if (!reader) throw Error("no data");
    const bytes = new Uint8Array(file.size_bytes);
    let offset = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length) { await reader.cancel(); throw Error("size"); }
      bytes.set(value, offset);
      offset += value.length;
    }
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha = Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
    if (offset !== bytes.length || sha !== source.sha256) throw Error("integrity");
    await api.received(operation, offset, sha);
    operation = undefined;
    return { files, more: page.has_more, text: decodeConfig(bytes) };
  } finally {
    await fmApi(device, view).signal(lease_id, operation ? "cancel" : "stop", operation);
  }
}

// A fixed, passive probe only. No user or model text is interpolated.
export const diskProbe = [
  "$ErrorActionPreference='SilentlyContinue'",
  "Get-WmiObject Win32_OperatingSystem | ForEach-Object { 'RAM|'+$_.FreePhysicalMemory+'|'+$_.TotalVisibleMemorySize }",
  "Get-WmiObject Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { 'VOL|'+$_.DeviceID+'|'+$_.FreeSpace+'|'+$_.Size }",
  "Get-WmiObject MSStorageDriver_FailurePredictStatus -Namespace root\\wmi | ForEach-Object { 'SMART|'+$_.PredictFailure }",
  "if(Get-Command Get-PhysicalDisk){ Get-PhysicalDisk | ForEach-Object { $r=$_ | Get-StorageReliabilityCounter; 'DRV|'+$_.DeviceId+'|'+$r.Wear+'|'+$r.ReadLatencyMax+'|'+$r.WriteLatencyMax } }",
  "Get-WmiObject Win32_PerfFormattedData_PerfDisk_PhysicalDisk | Where-Object { $_.Name -eq '_Total' } | ForEach-Object { 'QUEUE|'+$_.CurrentDiskQueueLength }",
].join("; ");

export function parseDisk(output: string) {
  const summary: string[] = [];
  for (const raw of output.split(/\r?\n/).slice(0, 100)) {
    const line = raw.trim();
    const [, id, a, b, c] = line.split("|");
    if (/^VOL\|[A-Z]:\|\d{1,16}\|\d{1,16}$/.test(line) && +b > 0 && +a <= +b)
      summary.push(id + " свободно " + (+a / 2**30).toFixed(1) + " из " + (+b / 2**30).toFixed(1) + " ГиБ (" + Math.round(100 * +a / +b) + "%)");
    if (/^RAM\|\d{1,15}\|\d{1,15}$/.test(line) && +a > 0 && +id <= +a)
      summary.push("ОЗУ · свободно " + (+id / 2**20).toFixed(1) + " из " + (+a / 2**20).toFixed(1) + " ГиБ");
    if (/^SMART\|(True|False)$/.test(line))
      summary.push("SMART · прогноз отказа " + (id === "True" ? "да" : "нет"));
    if (/^DRV\|\d{1,5}\|\d{0,3}\|\d{0,16}\|\d{0,16}$/.test(line))
      summary.push("Диск " + id + " · износ " + (a && +a <= 100 ? a + "%" : "н/д") + " · максимум задержки чтения/записи, мс " + (b || "н/д") + "/" + (c || "н/д"));
    if (/^QUEUE\|\d{1,8}$/.test(line)) summary.push("Текущая очередь дисков " + id);
  }
  if (!summary.length) throw Error("Нет доступных показателей диска");
  return summary.slice(0, 16).join("\n") + "\nОтсутствующие показатели неизвестны. Максимум задержки не отражает среднее время.";
}

export async function diskHealth(device: number, sn: string, org: number, session: string, signal: AbortSignal) {
  let started = false;
  let changed = () => {};
  const terminal = new ConsoleSession(device, sn, org, session, () => changed());
  const hide = () => terminal.pageHide();
  const abort = () => { void terminal.disconnect(); };
  window.addEventListener("pagehide", hide);
  signal.addEventListener("abort", abort);
  try {
    return await new Promise<string>((resolve, reject) => {
      changed = () => {
        if (terminal.phase === "offline" || terminal.phase === "closing" || terminal.problem)
          return reject(Error(terminal.problem || "Сеанс прерван"));
        if (terminal.phase !== "ready") return;
        if (!started) {
          started = true;
          if (!terminal.run(diskProbe, "powershell", 15)) reject(Error("Не удалось запустить проверку"));
          return;
        }
        const p = terminal.profile;
        if (p.exit !== 0 || p.dropped || p.gaps || p.truncated) return reject(Error("Получены неполные данные"));
        try { resolve(parseDisk(terminal.buffer.snapshot().filter(e => e.kind === "out").map(e => e.text).join(""))); }
        catch (error) { reject(error); }
      };
      if (!session || !sn || signal.aborted) return reject(Error("Сеанс недоступен"));
      void terminal.connect().catch(reject);
    });
  } finally {
    changed = () => {};
    signal.removeEventListener("abort", abort);
    window.removeEventListener("pagehide", hide);
    await terminal.disconnect();
  }
}
