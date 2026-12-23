import { onChange, watchChanges } from "../../utils/portalChanges";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Button, Modal } from "antd";
import { TransferProgress, type Transfer } from "./TransferProgress";
import { CloseOutlined, FolderOpenOutlined, FullscreenExitOutlined, FullscreenOutlined, HddOutlined, HomeOutlined, LoadingOutlined } from "@ant-design/icons";
import { TerminalPanel, useTerminalPanel, type Directory } from "../devices/TerminalPanel";
import { FileBrowser } from "./FileBrowser";
import { waitForFileState as wait } from "./session";
import { useSearchParams } from "react-router";
import { useSession } from "../../session/SessionContext";
import { loadDeviceDirectory } from "../../api/deviceDirectory";
import { fmApi, fmError, fmRetryAfter, fmReason, fmStorage, MAX_FM_BYTES, type FmEntry, type FmReadiness } from "../../api/fileManager";
import { fmWithinRoot } from "./navigation";
import { chooseDownloadTarget, saveVerifiedDownload } from "./saveDownload";
import { trackPcSession } from "../../utils/pcSessions";
import "./files.css";

type Active = { device: number; lease: string; abort: AbortController; operation?: string; expiresAt: number };

function digest(file: Blob, signal: AbortSignal, progress: (bytes: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./hash.worker.ts", import.meta.url), { type: "module" });
    const cleanup = () => { worker.terminate(); signal.removeEventListener("abort", abort); };
    const abort = () => { cleanup(); reject(new Error("Cancelled")); };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = () => { cleanup(); reject(new Error("Checksum failed")); };
    worker.onmessage = ({ data }: MessageEvent<{ sha256?: string; bytes?: number }>) => {
      if (data.bytes !== undefined) { progress(data.bytes); return; }
      cleanup();
      if (!data.sha256) { reject(new Error("Checksum failed")); return; }
      progress(file.size);
      resolve(data.sha256);
    };
    worker.postMessage({ file });
  });
}

async function delay(signal: AbortSignal, ms = 700) {
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new Error("Cancelled")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
  });
}

export default function FilesPage() {
  const { user } = useSession();
  const [params] = useSearchParams();
  const rawTarget = params.get("device_id");
  const target = rawTarget && /^[1-9][0-9]*$/.test(rawTarget) && Number.isSafeInteger(Number(rawTarget)) ? Number(rawTarget) : undefined;
  if (rawTarget !== null && target === undefined) return <Alert type="warning" title="Некорректный номер терминала" />;
  if (!user || ![1, 2, 3, 5].includes(user.role_id ?? 0)) return <Alert type="warning" title="Для файлового менеджера нужны права управления терминалом." />;
  if (typeof user.org_id !== "number" || user.org_id <= 0) return <Alert type="info" title="Выберите организацию для работы с файлами терминала." />;
  return <TenantFiles key={`${user.org_id}:${user.sub}:${user.session_id}:${target ?? "all"}`} org={user.org_id} target={target} />;
}

function TenantFiles({ org, target }: { org: number; target?: number }) {
  const [directory, setDirectory] = useState<Directory>();
  const [ready, setReady] = useState<FmReadiness>();
  const [device, setDevice] = useState<number>();
  const [roots, setRoots] = useState<string[]>([]);
  useEffect(() => device ? watchChanges(org, device) : undefined, [org, device]);
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<FmEntry[]>([]);
  const [offset, setOffset] = useState(0);
  const [more, setMore] = useState(false);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [connected, setConnected] = useState(false);
  const [phase, setPhase] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [transfer, setTransfer] = useState<Transfer>();
  const [selectedFile, setSelectedFile] = useState<string>();
  const [history, setHistory] = useState([{ path: "", offset: 0 }]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [drains, setDrains] = useState<Record<number, number>>({});
  const [now, setNow] = useState(Date.now());
  const [view] = useState(() => crypto.randomUUID());
  const panel = useTerminalPanel(!!transfer);
  const current = useRef<Active | undefined>(undefined);
  const mounted = useRef(true);
  const locked = useRef(false);
  const generation = useRef(0);
  const closing = useRef<Promise<void> | undefined>(undefined);
  const transferRef = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const selecting = useRef(false);
  const probeAbort = useRef<AbortController | undefined>(undefined);
  const deadlines = useRef<Record<number, number>>({});
  const refreshDevices = useRef<() => Promise<void>>(async () => {});

  const rememberDrain = useCallback((id: number, until: number) => {
    deadlines.current[id] = Math.max(deadlines.current[id] || 0, until);
    if (mounted.current) { setNow(Date.now()); setDrains({ ...deadlines.current }); }
  }, []);

  // Single teardown owner. Cancel already closes the lease; do not send a second stop.
  const close = useCallback((message = ""): Promise<void> => {
    if (closing.current) return closing.current;
    const active = current.current;
    current.current = undefined;
    generation.current++;
    probeAbort.current?.abort();
    probeAbort.current = undefined;
    active?.abort.abort();
    if (mounted.current) {
      setConnected(false); setEntries([]); setPath(""); setRoots([]); setReady(undefined);
      setSelectedFile(undefined); setPhase("");
      if (message) setError(message);
    }
    const work = async () => {
      if (!active) return;
      let until = Math.max(active.expiresAt + 5000, Date.now());
      rememberDrain(active.device, until);
      if (mounted.current) setPhase("Завершаем предыдущий сеанс…");
      try {
        const stopped = await fmApi(active.device, view).signal(active.lease, active.operation ? "cancel" : "stop", active.operation);
        if (stopped.retry_after_sec !== undefined) {
          until = Date.now() + stopped.retry_after_sec * 1000;
          deadlines.current[active.device] = until;
          if (mounted.current) setDrains({ ...deadlines.current });
        }
      } catch {
        // Conservative lease bound remains authoritative when delivery is unknown.
        if (mounted.current) setNotice("Подтверждение остановки не получено. Ожидаем безопасного истечения аренды.");
      }
      rememberDrain(active.device, until);
      while (mounted.current && Date.now() < until) {
        if (mounted.current) setPhase(`Завершаем сеанс: ${Math.ceil((until - Date.now()) / 1000)} с`);
        try { await delay(lifetime.current!.signal, Math.min(500, until - Date.now())); } catch { break; }
      }
    };
    const promise = work().finally(() => { if (closing.current === promise) closing.current = undefined; });
    closing.current = promise;
    return promise;
  }, [rememberDrain, view]);

  const setPending = (value: boolean) => {
    // A cancelled read can finish before the concurrent close / drain.
    if (!value && closing.current) return;
    locked.current = value;
    if (mounted.current) setBusy(value);
  };
  const fail = async (failure: unknown) => {
    const message = fmError(failure);
    if (mounted.current && transferRef.current) setTransfer(t => t && { ...t, closing: true, phase: "Останавливаем операцию…" });
    await close(message);
    if (mounted.current) {
      setDevice(undefined); setPhase("");
      setTransfer(t => t && { ...t, closing: false, result: message, phase: "Операция завершена с ошибкой" });
    }
  };

  useEffect(() => {
    mounted.current = true; lifetime.current = new AbortController();
    const controller = lifetime.current;
    let refreshing = false;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const load = async (manual = false) => {
      if (!manual && (current.current || locked.current)) return;
      if (refreshing || document.visibilityState !== "visible" || controller.signal.aborted) return;
      clearTimeout(pending);
      pending = undefined;
      refreshing = true; setLoading(true);
      try {
        const { devices, settings } = await loadDeviceDirectory(org, "files", controller.signal, target);
        if (controller.signal.aborted) return;
        setDirectory({ devices, settings });
        setLoading(false);
        // Inventory only. FM readiness is requested exclusively by select().
      } catch { if (!controller.signal.aborted) { setError("Не удалось обновить список терминалов."); setLoading(false); } }
      finally { refreshing = false; }
    };
    refreshDevices.current = () => load(true);
    const release = watchChanges(org);
    const schedule = () => {
      if (pending || current.current || controller.signal.aborted) return;
      pending = setTimeout(() => {
        pending = undefined;
        if (refreshing) schedule();
        else void load();
      }, 10000);
    };
    const off = onChange(null, ["presence"], schedule);
    const visible = () => void load();
    document.addEventListener("visibilitychange", visible);
    void load(); const timer = setInterval(() => void load(), 90000);
    const unload = (event: BeforeUnloadEvent) => { if (current.current || locked.current || transferRef.current) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", unload);
    return () => { release(); off(); mounted.current = false; controller.abort(); clearInterval(timer); clearTimeout(pending); document.removeEventListener("visibilitychange", visible); window.removeEventListener("beforeunload", unload); void close(); };
  }, [org, target, close]);

  useEffect(() => {
    const end = Math.max(0, ...Object.values(drains));
    if (end <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(1000, Math.max(0, end - Date.now())));
    return () => clearTimeout(timer);
  }, [drains, now]);

  useEffect(() => {
    if (!connected) return;
    const untrack = trackPcSession(() => {
      // A transfer already in progress may finish before the next check.
      if (!transferRef.current) void close("Бесплатное время закончилось");
    });
    let running = false;
    const timer = setInterval(async () => {
      const active = current.current;
      if (!active || running) return; running = true;
      try {
        const api = fmApi(active.device, view, active.abort.signal);
        // The server may apply renew even if its response is lost. Keep the worst-case bound.
        active.expiresAt = Math.max(active.expiresAt, Date.now() + 90000);
        const renewed = await api.signal(active.lease, "renew");
        await wait(api, active.lease, active.abort.signal, state =>
          state.state === "active" && !!state.applied_expires_at && Date.parse(state.applied_expires_at) >= Date.parse(renewed.expires_at), 6000, 1500);
      } catch (failure) {
        if (current.current === active) {
          setPending(true); await fail(failure); setPending(false);
        }
      } finally { running = false; }
    }, 15000);
    return () => { untrack(); clearInterval(timer); };
  }, [connected, close]); // Active identity fences every asynchronous callback.

  const list = async (active: Active, target: string, pageOffset = 0) => {
    const api = fmApi(active.device, view, active.abort.signal);
    const result = await api.navigate(active.lease, target, pageOffset);
    if (result.state !== "completed") throw new Error(result.error_code || "fm_path_or_session_failed");
    if (current.current !== active) throw new Error("Cancelled");
    active.operation = undefined;
    setEntries(result.entries); setPath(target); setOffset(pageOffset); setMore(result.has_more === true);
    setPhase("Каталог получен");
  };

  const browse = async (target: string, pageOffset = 0, historyTarget?: number) => {
    const active = current.current;
    if (!active || locked.current || transferRef.current) return;
    if (target && !fmWithinRoot(target, roots)) { setError("Путь вне доступных каталогов терминала."); return; }
    setPending(true); setError(""); setPhase("Открываем каталог…"); setSelectedFile(undefined);
    try {
      if (target) await list(active, target, pageOffset);
      else { setPhase("Выберите диск или каталог"); setPath(""); setEntries([]); setOffset(0); setMore(false); }
      if (historyTarget !== undefined) setHistoryIndex(historyTarget);
      else if (target !== path || pageOffset !== offset) {
        const next = [...history.slice(0, historyIndex + 1), { path: target, offset: pageOffset }].slice(-64);
        setHistory(next); setHistoryIndex(next.length - 1);
      }
    } catch (failure) { if (current.current === active) await fail(failure); }
    finally { setPending(false); }
  };

  const select = async (id?: number) => {
    if (locked.current || transferRef.current || selecting.current) return;
    if (id !== undefined && id === current.current?.device) { await browse(""); return; }
    if (id && (deadlines.current[id] || 0) > Date.now()) return;
    selecting.current = true;
    setPending(true); setError(""); setNotice("");
    try {
      await close();
      if (!mounted.current) return;
      setDevice(id); setHistory([{ path: "", offset: 0 }]); setOffset(0); setMore(false); setHistoryIndex(0); setSelectedFile(undefined);
      if (!id) {
        setPhase("Обновляем онлайн-терминалы…");
        await refreshDevices.current();
        if (mounted.current) setPhase("");
        return;
      }
      const selection = generation.current;
      const controller = new AbortController(); probeAbort.current = controller;
      const signal = AbortSignal.any([lifetime.current!.signal, controller.signal]);
      const api = fmApi(id, view, signal);
      setPhase("Проверяем доступность агента…");
      const ready = await api.probe(crypto.randomUUID());
      if (!mounted.current || generation.current !== selection || signal.aborted) return;
      setReady(ready);
      if (!ready.available) { setPhase(""); setError(fmReason[ready.state] || "Агент недоступен"); return; }
      setPhase("Подключаемся к терминалу…");
      const session = await api.start(ready.request_id);
      const active: Active = { device: id, lease: session.lease_id, abort: new AbortController(), expiresAt: Date.now() + 90000 };
      if (!mounted.current || generation.current !== selection || signal.aborted) { void fmApi(id, view).signal(session.lease_id, "stop").catch(() => {}); return; }
      current.current = active;
      const status = await wait(fmApi(id, view, active.abort.signal), active.lease, active.abort.signal, "active", 10000);
      if (current.current !== active) return;
      setRoots(status.roots || []); setConnected(true);
      panel.collapseMobile();
      setPhase("Сеанс активен. Выберите диск или доступный каталог.");
    } catch (failure) {
      if (id) rememberDrain(id, Date.now() + fmRetryAfter(failure) * 1000);
      if (mounted.current) await fail(failure);
    } finally { selecting.current = false; setPending(false); }
  };

  const transferFile = async (kind: "upload" | "download", target: string, file?: File) => {
    const active = current.current;
    if (!active || locked.current || transferRef.current) return;
    if (file && file.size > MAX_FM_BYTES) { setError("Размер файла превышает 64 МиБ."); return; }
    transferRef.current = true; setPending(true); setError(""); setNotice("");
    const name = file?.name || target.split("\\").pop() || "download";
    setTransfer({ name, kind, step: 1, total: file?.size, closing: false,
      phase: file ? "Подготовка файла…" : "Выбор папки для сохранения…" });
    const update = (patch: Partial<Transfer>) => {
      if (current.current === active) setTransfer(old => old && !old.closing && !old.result ? { ...old, ...patch } : old);
    };
    const step = (step: Transfer["step"], phase: string, total?: number) => {
      update({ step, phase, bytes: total === undefined ? undefined : 0, ...(total === undefined ? {} : { total }) });
      let next = 0;
      return (bytes: number) => {
        const now = performance.now();
        if (now < next && bytes !== total) return;
        next = now + 150;
        update({ bytes });
      };
    };
    try {
      const destination = kind === "download" ? await chooseDownloadTarget(name) : undefined;
      if (current.current !== active) return;
      active.abort.signal.throwIfAborted();
      if (destination === null) {
        setTransfer(undefined); transferRef.current = false; setPhase("Скачивание отменено");
        return;
      }
      const signal = AbortSignal.any([active.abort.signal, AbortSignal.timeout(90000)]);
      const api = fmApi(active.device, view, signal);
      if (kind === "download") step(1, "Терминал готовит и отправляет файл…");
      const operation = await api.create(active.lease, kind, target); active.operation = operation.id;
      if (kind === "upload" && file) {
        const sha = await digest(file, signal, step(1, "Проверяем файл перед отправкой…", file.size));
        const grant = await api.manifest(operation.id, file.size, sha);
        step(2, "Отправляем файл в хранилище…");
        await fmStorage(grant, signal, file);
        step(3, "Проверяем загрузку в хранилище…");
        await api.sourceComplete(operation.id);
        step(3, "Терминал получает, проверяет и записывает файл…");
        await wait(api, operation.id, signal, "completed");
        active.operation = undefined;
        if (current.current !== active) return;
        step(4, "Файл записан. Обновляем каталог…");
        try { await list(active, path, offset); setSelectedFile(file.name); }
        catch {
          if (current.current !== active) return;
          await close();
          if (mounted.current) {
            setTransfer(undefined); transferRef.current = false; setDevice(undefined); setPhase("");
            setNotice("Файл записан, но список не обновлён. Сеанс завершён. Повторная загрузка не нужна.");
          }
          return;
        }
      } else {
        const source = await wait(api, operation.id, signal, "verifying"); const grant = await api.download(operation.id);
        const progress = step(2, "Скачиваем файл…", source.size_bytes);
        const response = await fmStorage(grant, signal); const reader = response.body?.getReader();
        if (!reader) throw new Error("fm_integrity_failed");
        const chunks: Uint8Array<ArrayBuffer>[] = []; let size = 0;
        for (;;) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.byteLength;
          if (size > MAX_FM_BYTES || size > (source.size_bytes ?? 0)) { await reader.cancel(); throw new Error("fm_integrity_failed"); }
          progress(size);
          chunks.push(value.buffer instanceof ArrayBuffer ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : value.slice());
        }
        const blob = new Blob(chunks);
        const sha = await digest(blob, signal, step(3, "Проверяем целостность файла…", size));
        if (size !== source.size_bytes || sha !== source.sha256) throw new Error("fm_integrity_failed");
        await api.received(operation.id, size, sha);
        if (current.current !== active) return;
        active.operation = undefined;
        step(4, "Сохраняем проверенный файл…");
        try { await saveVerifiedDownload(blob, name, destination, signal); }
        catch {
          if (current.current === active) setTransfer(old => old && { ...old, result: "Файл получен и проверен, но сохранить его не удалось. Проверьте доступ к выбранной папке и свободное место; затем повторите скачивание." });
          return;
        }
      }
      if (mounted.current && current.current === active) { setTransfer(undefined); transferRef.current = false; setPhase("Файл проверен и передан"); }
    } catch (failure) { if (current.current === active) await fail(failure); }
    finally { setPending(false); }
  };

  const cancelTransfer = async () => {
    if (closing.current || transfer?.closing || transfer?.result) return;
    setTransfer(old => old && { ...old, closing: true, phase: "Останавливаем операцию…" });
    setPending(true);
    await close("Операция отменена. Если запись уже началась, её результат нужно проверить после восстановления сеанса.");
    if (mounted.current) { setPhase(""); setDevice(undefined); }
    if (mounted.current) setTransfer(old => old && { ...old, closing: false, result: "Сеанс завершён. При неопределённом результате записи новая передача будет недоступна до проверки состояния." });
    setPending(false);
  };

  useEffect(() => {
    if (!full || transfer) return;
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) setFull(false); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [full, transfer]);

  const disabled = busy || !!transfer;
  const unavailable = (item: Directory["devices"][number]) =>
    !!item.is_blocked || directory?.settings.get(item.device_id)?.is_active === false || (drains[item.device_id] || 0) > now;
  const direct = directory?.devices.find(d => d.device_id === target);
  const end = () => { panel.show(true); void select(); };
  const travel = (index: number) => {
    const location = history[index];
    if (location) void browse(location.path, location.offset, index);
  };

  return <>
    <div className="console-page fm" data-full={full}>
      <div className="cp-bar fm-head">
        {panel.toggle}
        <strong>Файлы{device && ` · ${device}`}</strong>
        {connected && <span className="cp-state"><i data-online="true" />Монопольный сеанс</span>}
        <div className="fm-actions">
          {connected && <button disabled={disabled} onClick={end} title="Завершить сеанс" aria-label="Завершить сеанс">
            <CloseOutlined /><span className="fm-wide">Завершить сеанс</span>
          </button>}
          <button onClick={() => setFull(!full)} title={full ? "Свернуть (Esc)" : "На весь экран"}>
            {full ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
          </button>
        </div>
      </div>
      {(error || notice) && <div role="alert" className="fm-notice">
        {error || notice}<button aria-label="Скрыть сообщение" onClick={() => { setError(""); setNotice(""); }}><CloseOutlined /></button>
      </div>}
      <div className="cp-body">
        <TerminalPanel panel={panel} directory={directory} loading={loading} selected={device} disabled={disabled}
          reload={() => void refreshDevices.current()} select={select} unavailable={unavailable}
          badge={id => (drains[id] || 0) > now ? "Завершение" : id === device && connected ? "Подключён" : ""}
          home={<button role="treeitem" className="fm-home" aria-current={!device} disabled={disabled} onClick={end}><HomeOutlined />Обзор парка</button>}
          drives={connected && roots.map(root => <button key={root} role="treeitem" aria-level={2} className="fm-drive"
            aria-current={fmWithinRoot(path, [root])} disabled={disabled} onClick={() => void browse(root)}><HddOutlined />{root}</button>)} />
        <section aria-label="Файловый менеджер">
          {!connected ? <div className="cp-intro fm-intro">
            {busy ? <LoadingOutlined /> : <FolderOpenOutlined />}
            <h2>{busy ? "Подождите…" : target ? `Терминал ${target}` : "Открыть файлы терминала"}</h2>
            {!busy && <>
              <p>{target ? direct ? directory?.settings.get(target)?.address || direct.sn : loading ? "Поиск терминала…" : "Терминал недоступен"
                : "Найдите терминал по номеру, SN, названию или адресу. Выберите его в списке, чтобы подключиться."}</p>
              {target ? <button disabled={!direct || unavailable(direct)} onClick={() => void select(target)}>Подключиться</button>
                : <button onClick={panel.find}>Найти терминал <kbd>Ctrl K</kbd></button>}
              <p>Пока вы работаете с файлами, консоль и трансляции этого терминала недоступны.</p>
            </>}
          </div> : <FileBrowser path={path} roots={roots} entries={entries} offset={offset} more={more} disabled={disabled}
            writable={ready?.write_available === true} browse={browse} transfer={transferFile}
            selected={selectedFile} select={setSelectedFile}
            back={historyIndex > 0 ? () => travel(historyIndex - 1) : undefined}
            forward={historyIndex + 1 < history.length ? () => travel(historyIndex + 1) : undefined} />}
          <div className="fm-status"><span role="status">{phase || "Нет активного сеанса"}</span>
            {connected && <span>{ready?.write_available ? "До 64 МиБ · без перезаписи" : "Только чтение"}</span>}
          </div>
        </section>
      </div>
    </div>
    <Modal open={!!transfer} title={transfer?.name} closable={false} keyboard={false} maskClosable={false}
      footer={transfer?.result ? <Button type="primary" onClick={() => { setTransfer(undefined); transferRef.current = false; }}>Понятно</Button> : <Button danger disabled={transfer?.closing} onClick={() => void cancelTransfer()}>Отменить операцию</Button>}>
      {transfer && (transfer.result ? <Alert type="warning" title={transfer.result} /> : <TransferProgress transfer={transfer} />)}
    </Modal>
  </>;
}
