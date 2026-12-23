import { useEffect, useRef, useState } from "react";
import { ClearOutlined, CopyOutlined, FullscreenExitOutlined, FullscreenOutlined, PoweroffOutlined,
  SendOutlined, StopOutlined, DashboardOutlined, DownOutlined } from "@ant-design/icons";
import { useSession } from "../../session/SessionContext";
import { ConsoleSession, type Shell } from "../../utils/consoleSession";
import "./console.css";

interface Props {
  sn: string;
  deviceId?: number;
  sys?: string;
  tags?: Array<{ tag: string; value: string }>;
  app?: string;
  orgId: number;
  isActiveTab?: boolean;
  onActive?: (active: boolean) => void;
  blocked?: boolean;
  online?: boolean;
}
export function systemOf({ sys, tags }: Pick<Props, "sys" | "tags">) {
  return (sys || tags?.find(t => t.tag.trim().toLowerCase() === "sys")?.value || "").trim().toLowerCase();
}
const stateNames = {
  offline: "Отключено", connecting: "Подключение…", ready: "Готово", closing: "Отключение…",
  running: "Выполняется", cancelling: "Отмена…",
};
const ms = (n?: number) => n === undefined ? "—" : `${n} мс`;

export default function DeviceConsoleTab(props: Props) {
  const { user } = useSession();
  const nativeSystem = systemOf(props);
  const dual = nativeSystem === "esp32" && props.tags?.some(t => t.tag === "console" && t.value === "linux");
  const system = dual ? "linux" : nativeSystem;
  const session = user?.session_id ?? "";
  if (![1,3,5].includes(user?.role_id ?? 0)) return <p>Нет доступа к консоли</p>;
  return <Terminal key={JSON.stringify([props.orgId, props.deviceId, props.sn, user?.sub, session, system])}
    {...props} dual={dual} system={system} session={session} />;
}

function Terminal({ deviceId, sn, orgId, system, session, dual, isActiveTab = true, onActive, blocked, online }: Props & {
  session: string; system: string; dual?: boolean;
}) {
  const [, refresh] = useState(0);
  const frame = useRef(0);
  const mounted = useRef(false);
  const [terminal] = useState(() => new ConsoleSession(deviceId ?? 0, sn, orgId, session, () => {
    if (!mounted.current || frame.current) return;
    frame.current = requestAnimationFrame(() => { frame.current = 0; refresh(v => v + 1); });
  }));
  const [keep, setKeep] = useState(false);
  const [full, setFull] = useState(false);
  const [details, setDetails] = useState(false);
  const [follow, setFollow] = useState(true);
  const [copyMsg, setCopyMsg] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLPreElement>(null);
  const field = useRef({ history: [] as string[], index: -1, draft: "" });
  const [shell, setShell] = useState<Shell>(system === "linux" ? "linux" : "cmd");
  const [ttl, setTtl] = useState(30);
  const { profile: p, phase, problem } = terminal;
  const [journal, showJournal] = useState(false);
  const liveLog = system === "esp32" || (dual === true && journal);
  const ready = phase === "ready";
  const active = phase !== "offline";
  const enabled = !!deviceId && !!session && !!sn && !blocked && (system === "windows" || system === "linux" || liveLog);
  const lines = terminal.buffer.snapshot();

  useEffect(() => {
    mounted.current = true;
    const hide = () => terminal.pageHide();
    window.addEventListener("pagehide", hide);
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", hide);
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      void terminal.disconnect();
      onActive?.(false);
    };
  }, [terminal, onActive]);
  useEffect(() => { onActive?.(active); }, [active, onActive]);
  useEffect(() => {
    if (!isActiveTab) setFull(false);
    if (!enabled || (!isActiveTab && !keep)) void terminal.disconnect();
  }, [enabled, isActiveTab, keep, terminal]);
  useEffect(() => {
    if (!full) return;
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setFull(false); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [full]);
  useEffect(() => {
    if (ready && isActiveTab) input.current?.focus({ preventScroll: true });
  }, [ready, isActiveTab]);
  useEffect(() => {
    const el = log.current;
    if (follow && el) el.scrollTop = el.scrollHeight;
  }, [follow, lines.length, lines.at(-1)?.text.length, full]);

  function submit() {
    const el = input.current;
    if (!el || !ready || !enabled) return;
    const text = el.value;
    if (!terminal.run(text, shell, ttl)) return;
    const h = field.current;
    h.history = [text, ...h.history.filter(item => item !== text)].slice(0, 50);
    h.index = -1;
    h.draft = el.value = "";
    setFollow(true);
  }
  function keys(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") { e.preventDefault(); submit(); return; }
    if (e.ctrlKey && e.key.toLowerCase() === "c" && !window.getSelection()?.toString() &&
      e.currentTarget.selectionStart === e.currentTarget.selectionEnd && phase === "running") {
      e.preventDefault(); terminal.cancel(); return;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "l") { e.preventDefault(); terminal.clear(); return; }
    if (!ready || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const h = field.current;
    if (h.index === -1) h.draft = e.currentTarget.value;
    h.index = Math.min(h.history.length - 1, Math.max(-1, h.index + (e.key === "ArrowUp" ? 1 : -1)));
    e.currentTarget.value = h.history[h.index] ?? h.draft;
  }
  async function copy() {
    try { await navigator.clipboard.writeText(lines.map(l => l.text).join("")); setCopyMsg("Скопировано"); }
    catch { setCopyMsg("Копирование запрещено"); }
  }
  const presets = system === "linux" ? ["help", "uname", "uptime", "demo"] :
    ["ver", "hostname", "ipconfig /all", "tasklist", "systeminfo", "dir"];
  return <div className="console-pane" data-full={full} data-state={phase}>
    <div className="cp-bar">
      <span className="cp-state" role="status"><i data-online={ready || phase === "running"} />{stateNames[phase]}</span>
      <span className="cp-sn">{sn}</span>
      {dual && <select aria-label="Режим консоли" disabled={active} value={journal ? "esp32" : "linux"}
        onChange={e => { showJournal(e.target.value === "esp32"); terminal.clear(); }}>
        <option value="linux">Linux · диагностика</option><option value="esp32">ESP32 · журнал</option>
      </select>}
      <button className="cp-primary" disabled={phase === "closing" || !enabled}
        onClick={() => active ? void terminal.disconnect() : void terminal.connect(liveLog)}>
        <PoweroffOutlined />{active ? "Отключить" : "Подключить"}
      </button>
      <button title="Профиль консоли" aria-expanded={details} onClick={() => setDetails(!details)}><DashboardOutlined /></button>
      <button title="Скопировать вывод" disabled={!lines.length} onClick={() => void copy()}><CopyOutlined /></button>
      <button title="Очистить вывод · Ctrl L" onClick={() => { terminal.clear(); setCopyMsg(""); }}><ClearOutlined /></button>
      <button title={full ? "Свернуть" : "Развернуть"} onClick={() => setFull(!full)}>{full ? <FullscreenExitOutlined /> : <FullscreenOutlined />}</button>
    </div>
    {!enabled && <div role="alert">Консоль недоступна. Проверьте доступ, вход в портал и тег sys терминала.</div>}
    {enabled && !active && online === false && <div role="status">Терминал сейчас не в сети</div>}
    {problem && <div role="alert">{problem}</div>}
    {details && <dl className="cp-profile">
      {Object.entries({ Аренда: ms(p.leaseMs), WebSocket: ms(p.socketMs), "Первый вывод": ms(p.firstMs),
        "До завершения": ms(p.totalMs), "Байт UTF-8": p.bytes, Фрагменты: p.pieces, Повторы: p.duplicates,
        Пропуски: p.gaps, "Код выхода": p.exit ?? "—" }).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>}
    <div className="cp-display">
      <pre ref={log} tabIndex={0} aria-label="Вывод терминала"
        onScroll={e => { const el = e.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 28); }}>
        {lines.length ? lines.map((line, i) => <span key={i} className={line.kind}>{line.text}</span>) :
          <span className="note">{!active ? "Подключитесь для начала работы." : liveLog ? "Журнал устройства" :
            system === "linux" ? "Linux · диагностика Tank. Список операций — help." : "Команды выполняются по отдельности. Интерактивный ввод недоступен."}</span>}
      </pre>
      {!follow && <button className="cp-bottom" onClick={() => setFollow(true)}><DownOutlined /> К последней строке</button>}
    </div>
    {(p.dropped || p.truncated || p.gaps > 0) && <div role="alert">{p.dropped ? "Удалено начало буфера. " : ""}
      {p.truncated ? "Агент ограничил вывод. " : ""}{p.gaps > 0 ? `Пропущено фрагментов · ${p.gaps}` : ""}</div>}
    <div className="cp-command">
      {!liveLog && <><b>{shell === "powershell" ? "PS ›" : shell === "linux" ? "$" : "›"}</b>
        <input ref={input} disabled={!active || phase === "closing"} readOnly={!ready} maxLength={4096}
          spellCheck={false} autoComplete="off" autoCapitalize="off" aria-label="Команда"
          placeholder={phase === "running" ? "Ctrl C — прервать" : "Введите команду"} onKeyDown={keys}
          onChange={() => { field.current.index = -1; setCopyMsg(""); }} /></>}
      {phase === "running" || phase === "cancelling" ?
        <button disabled={phase !== "running"} onClick={() => terminal.cancel()}><StopOutlined /> Прервать</button> :
        <button className="cp-primary" disabled={!ready} onClick={() => liveLog ? terminal.run("", shell, 300, true) : submit()}>
          <SendOutlined /> {liveLog ? "Читать журнал" : "Выполнить"}</button>}
    </div>
    <div className="cp-bar cp-foot">
      {system === "windows" && <select aria-label="Оболочка" value={shell} disabled={active && !ready}
        onChange={e => { setShell(e.target.value as Shell); field.current = {history:[], index:-1, draft:""}; if (input.current) input.current.value = ""; }}>
        <option value="cmd">CMD</option><option value="powershell">PowerShell</option></select>}
      {!liveLog && <><select aria-label="Лимит времени" value={ttl} disabled={active && !ready} onChange={e => setTtl(Number(e.target.value))}>
        {[10,30,60,120,300].map(n => <option value={n} key={n}>{n} с</option>)}</select>
        <select aria-label="Вставить команду" disabled={!ready} value="" onChange={e => { if (input.current) { input.current.value = e.target.value; input.current.focus(); } }}>
          <option value="">Вставить…</option>{presets.map(s => <option key={s}>{s}</option>)}</select></>}
      {!onActive && <label><input type="checkbox" checked={keep} onChange={e => setKeep(e.target.checked)} /> Сохранять на вкладках</label>}
      <span>{copyMsg || (p.totalMs !== undefined ? `${ms(p.totalMs)} · ${p.bytes} Б` : "↑ ↓ История")}</span>
    </div>
  </div>;
}
