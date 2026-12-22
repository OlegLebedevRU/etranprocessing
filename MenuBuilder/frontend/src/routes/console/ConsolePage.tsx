import { useEffect, useRef, useState } from "react";
import { CodeOutlined, DesktopOutlined, MenuFoldOutlined, MenuUnfoldOutlined, ReloadOutlined, SearchOutlined } from "@ant-design/icons";
import { useSearchParams } from "react-router";
import { useSession } from "../../session/SessionContext";
import { loadDeviceDirectory } from "../../api/deviceDirectory";
import { linkedDevice } from "../../utils/deviceSelection";
import DeviceConsoleTab, { systemOf } from "../devices/DeviceConsoleTab";

type Directory = Awaited<ReturnType<typeof loadDeviceDirectory>>;
export default function ConsolePage() {
  const { user } = useSession();
  if (!user || ![1, 3, 5].includes(user.role_id ?? 0)) return <p>Нет доступа к консоли</p>;
  return <TenantConsolePage key={`${user.org_id}:${user.sub}:${user.session_id}`} orgId={Number(user.org_id)} />;
}

function TenantConsolePage({ orgId }: { orgId: number }) {
  const [params, setParams] = useSearchParams();
  const [directory, setDirectory] = useState<Directory>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refresh, reload] = useState(0);
  const [query, search] = useState("");
  const [online, setOnline] = useState(false);
  const [shown, show] = useState(true);
  const [active, setActive] = useState(false);
  const [pending, choose] = useState<number>();
  const field = useRef<HTMLInputElement>(null);
  const devices = directory?.devices ?? [];
  const selected = linkedDevice(devices, params);
  const details = (id: number) => directory?.settings.get(id);
  const q = query.toLowerCase().trim();
  const visible = devices.filter(d => (!online || d.status === "online") &&
    [d.device_id, d.sn, details(d.device_id)?.note, details(d.device_id)?.address, systemOf(d)]
      .some(x => String(x ?? "").toLowerCase().includes(q)));

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    void loadDeviceDirectory(orgId, "console", controller.signal)
      .then(dir => { if (!controller.signal.aborted) setDirectory(dir); })
      .catch(() => { if (!controller.signal.aborted) setError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [orgId, refresh]);

  useEffect(() => {
    const find = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        show(true);
        requestAnimationFrame(() => field.current?.select());
      }
    };
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, []);

  function select(id: number, confirmed = false) {
    if (active && selected?.device_id !== id && !confirmed) { choose(id); return; }
    choose(undefined);
    setParams({ device_id: String(id) });
    if (window.matchMedia("(max-width: 760px)").matches) show(false);
  }

  return <div className="console-page">
    <div className="cp-bar">
      <button onClick={() => show(!shown)} aria-expanded={shown} title="Список терминалов">
        {shown ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />} Терминалы
      </button>
      <strong>Консоль</strong>
      {selected && <span>{selected.device_id}　{details(selected.device_id)?.note}</span>}
      {selected && selected.tags.some(t => (t.tag === "sys" && t.value === "windows") || (t.tag === "desktop" && t.value === "l4desk")) &&
        <a target="_blank" rel="noopener noreferrer" href={`/video?device_id=${selected.device_id}`}><DesktopOutlined /> Открыть экран ↗</a>}
    </div>
    {error && <div role="alert">Список недоступен. <button onClick={() => reload(refresh + 1)}>Повторить</button></div>}
    <div className="cp-body">
      {shown && <aside>
        <label><SearchOutlined /><input type="search" ref={field} placeholder="Поиск · Ctrl K" aria-label="Поиск терминала"
          value={query} onChange={e => search(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && visible.length === 1) select(visible[0].device_id); }} /></label>
        <div className="cp-bar">
          <button aria-pressed={!online} onClick={() => setOnline(false)}>Все</button>
          <button aria-pressed={online} onClick={() => setOnline(true)}>В сети</button>
          <button disabled={loading} title="Обновить список" onClick={() => reload(refresh + 1)}><ReloadOutlined spin={loading} /></button>
        </div>
        <div className="cp-list">
          {visible.map(d => <button key={d.device_id} aria-current={d.device_id === selected?.device_id}
            onClick={() => select(d.device_id)} title={details(d.device_id)?.address || d.sn}>
            <i data-online={d.status === "online"} />
            <strong>{d.device_id}</strong><small>{systemOf(d) || "—"}</small>
            <span>{details(d.device_id)?.note || details(d.device_id)?.address || d.sn}</span>
          </button>)}
          {!visible.length && <p>{loading ? "Загрузка…" : "Нет совпадений"}</p>}
        </div>
      </aside>}
      <section>
        {pending !== undefined && <div role="alert" className="cp-switch">
          Остановить консоль и перейти к ПК {pending}?
          <button onClick={() => choose(undefined)}>Остаться</button>
          <button onClick={() => select(pending, true)}>Перейти</button>
        </div>}
        {selected ? <DeviceConsoleTab deviceId={selected.device_id} sn={selected.sn} orgId={orgId}
          sys={selected.sys} tags={selected.tags} onActive={setActive} blocked={!!selected.is_blocked}
          online={selected.status === "online"} /> :
          <div className="cp-intro"><CodeOutlined /><h2>{selected === null && !loading ? "Терминал недоступен" : "Выберите терминал"}</h2>
            <p>Найдите ПК по номеру, названию или адресу. Подключение запускается вручную.</p>
            <button onClick={() => { show(true); requestAnimationFrame(() => field.current?.focus()); }}>Поиск терминала</button>
            <a href="/terminals">Открыть парк</a>
          </div>}
      </section>
    </div>
  </div>;
}
