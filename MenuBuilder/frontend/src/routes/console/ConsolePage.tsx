import { useEffect, useState } from "react";
import { CodeOutlined, DesktopOutlined } from "@ant-design/icons";
import { useSearchParams } from "react-router";
import { useSession } from "../../session/SessionContext";
import { loadDeviceDirectory } from "../../api/deviceDirectory";
import { linkedDevice } from "../../utils/deviceSelection";
import DeviceConsoleTab, { systemOf } from "../devices/DeviceConsoleTab";

import { TerminalPanel, useTerminalPanel, type Directory } from "../devices/TerminalPanel";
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
  const panel = useTerminalPanel();
  const [active, setActive] = useState(false);
  const [pending, choose] = useState<number>();
  const devices = directory?.devices ?? [];
  const selected = linkedDevice(devices, params);
  const details = (id: number) => directory?.settings.get(id);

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

  function select(id: number, confirmed = false) {
    if (active && selected?.device_id !== id && !confirmed) { choose(id); return; }
    choose(undefined);
    setParams({ device_id: String(id) });
    panel.collapseMobile();
  }

  return <div className="console-page">
    <div className="cp-bar">
      {panel.toggle}
      <strong>Консоль</strong>
      {selected && <span>{selected.device_id}　{details(selected.device_id)?.note}</span>}
      {selected && selected.tags.some(t => (t.tag === "sys" && t.value === "windows") || (t.tag === "desktop" && t.value === "l4desk")) &&
        <a target="_blank" rel="noopener noreferrer" href={`/video?device_id=${selected.device_id}`}><DesktopOutlined /> Открыть экран ↗</a>}
    </div>
    {error && <div role="alert">Список недоступен. <button onClick={() => reload(refresh + 1)}>Повторить</button></div>}
    <div className="cp-body">
      <TerminalPanel panel={panel} directory={directory} selected={selected?.device_id}
        loading={loading} reload={() => reload(refresh + 1)} select={select} system={systemOf} />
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
            <button onClick={panel.find}>Поиск терминала</button>
            <a href="/terminals">Открыть парк</a>
          </div>}
      </section>
    </div>
  </div>;
}
