import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { MenuFoldOutlined, MenuUnfoldOutlined, ReloadOutlined, SearchOutlined } from "@ant-design/icons";
import type { loadDeviceDirectory } from "../../api/deviceDirectory";
import type { DeviceListItem } from "../../api/devices";
import "./console.css";

export type Directory = Awaited<ReturnType<typeof loadDeviceDirectory>>;

export function useTerminalPanel(blocked = false) {
  const [shown, show] = useState(true);
  const field = useRef<HTMLInputElement>(null);
  const find = useCallback(() => {
    show(true);
    requestAnimationFrame(() => field.current?.select());
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!blocked && (e.ctrlKey || e.metaKey) && e.code === "KeyK") {
        e.preventDefault();
        find();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [blocked, find]);
  const collapseMobile = () => { if (window.matchMedia("(max-width: 760px)").matches) show(false); };
  const toggle = <button onClick={() => show(!shown)} disabled={blocked} aria-expanded={shown} title="Список терминалов">
    {shown ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />} Терминалы
  </button>;
  return { shown, show, field, find, collapseMobile, toggle };
}

type Props = {
  panel: ReturnType<typeof useTerminalPanel>; directory?: Directory; selected?: number;
  loading: boolean; disabled?: boolean; reload: () => void; select: (id: number) => void;
  system?: (item: DeviceListItem) => string | undefined | null;
  home?: ReactNode; badge?: (id: number) => string; drives?: ReactNode;
  unavailable?: (item: DeviceListItem) => boolean;
};

export function TerminalPanel({ panel, directory, selected, loading, disabled, reload, select,
  system, home, badge, drives, unavailable }: Props) {
  const [query, search] = useState("");
  const [online, setOnline] = useState(false);
  if (!panel.shown) return null;
  const details = (id: number) => directory?.settings.get(id);
  const q = query.toLowerCase().trim();
  const visible = (directory?.devices ?? []).filter(d => (!online || d.status === "online") &&
    [d.device_id, d.sn, d.description, details(d.device_id)?.note, details(d.device_id)?.address, system?.(d)]
      .some(x => String(x ?? "").toLowerCase().includes(q)));
  return <aside aria-label="Терминалы">
    <label><SearchOutlined /><input type="search" ref={panel.field} placeholder="Поиск · Ctrl K" aria-label="Поиск терминала"
      value={query} onChange={e => search(e.target.value)}
      onKeyDown={e => {
        if (e.key === "Enter" && !disabled && visible.length === 1 && !unavailable?.(visible[0])) select(visible[0].device_id);
      }} /></label>
    <div className="cp-bar">
      {home ? <span>В сети · {visible.length}</span> : <>
        <button aria-pressed={!online} onClick={() => setOnline(false)}>Все</button>
        <button aria-pressed={online} onClick={() => setOnline(true)}>В сети</button>
      </>}
      <button disabled={disabled || loading} title="Обновить список" onClick={reload}><ReloadOutlined spin={loading} /></button>
    </div>
    <div className="cp-list" role={home ? "tree" : undefined} aria-label="Список терминалов"
      onKeyDown={e => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
        const index = buttons.indexOf(e.target as HTMLButtonElement);
        if (index < 0) return;
        e.preventDefault();
        buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : index + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
      }}>
      {home}
      {visible.map(d => <div key={d.device_id}>
        <button role={home ? "treeitem" : undefined} aria-current={d.device_id === selected}
          disabled={disabled || unavailable?.(d)} onClick={() => select(d.device_id)} title={details(d.device_id)?.address || d.sn}>
          <i data-online={d.status === "online"} />
          <strong>{d.device_id}</strong><small>{badge?.(d.device_id) ?? (system?.(d) || "—")}</small>
          <span>{details(d.device_id)?.note || details(d.device_id)?.address || d.description || d.sn}</span>
        </button>
        {selected === d.device_id && drives}
      </div>)}
      {!visible.length && <p>{loading ? "Загрузка…" : "Нет совпадений"}</p>}
    </div>
  </aside>;
}
