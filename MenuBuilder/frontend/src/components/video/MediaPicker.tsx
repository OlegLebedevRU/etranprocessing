import { useEffect, useRef, useState } from "react";
import { AppstoreOutlined, BarsOutlined, DesktopOutlined, PlayCircleOutlined, ReloadOutlined, SearchOutlined, VideoCameraOutlined } from "@ant-design/icons";
import type { TerminalListProps } from "./TerminalList";
import { ProxyHelp } from "./ProxyHelp";
import "./VideoWall.css";
import "./camera-workspace.css";

type Props = TerminalListProps & {
  camera: boolean;
  treeToggle?: React.ReactNode;
  query: string; onQuery: (value: string) => void; onWall?: () => void;
};

export function MediaPicker({ camera, treeToggle, devices, terminalAddresses, terminalNames = {}, selectedDevice, onSelectDevice,
  loading, onRefresh, query, onQuery, onWall }: Props) {
  const title = camera ? "Камеры" : "Экраны";
  const refreshLabel = camera ? "Обновить список камер" : "Обновить список";
  const Icon = camera ? VideoCameraOutlined : DesktopOutlined;
  const [filter, setFilter] = useState("all");
  const [grid, setGrid] = useState(() => !window.matchMedia("(max-width: 550px)").matches);
  const input = useRef<HTMLInputElement>(null);
  const online = devices.filter(d => d.status === "online").length;
  const filtered = devices.filter(d => filter === "all" || (d.status === "online") === (filter === "online"));
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.code === "KeyK" && input.current?.getClientRects().length) {
        e.preventDefault();
        input.current.select();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return <div className="video-wall camera-picker">
    <header>
      {treeToggle}<strong>{title}</strong>
      <span className="dw-count">{online} из {devices.length} в сети</span>
      <div className="dw-tools">
        <ProxyHelp />
        {onWall && <button className="dw-accent" onClick={onWall} title={camera ? "До четырёх камер одновременно" : "До четырёх экранов одновременно"}>
          <AppstoreOutlined />Видеостена
        </button>}
      </div>
    </header>
    <div className="camera-browser-tools">
      <label><SearchOutlined /><input type="search" ref={input} placeholder="Номер, имя или адрес" title="Поиск по номеру, имени, серийному номеру или адресу · Ctrl K"
        aria-label={camera ? "Поиск камеры" : "Поиск экрана"} value={query} onChange={e => onQuery(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter" && filtered.length === 1 && !filtered[0].is_blocked) onSelectDevice(filtered[0]);
        }} /></label>
      <button aria-label={refreshLabel} title={refreshLabel} disabled={loading} onClick={onRefresh}><ReloadOutlined spin={loading} /></button>
      <div role="group" aria-label="Состояние терминала">
        {[["all", "Все"], ["online", "В сети"], ["offline", "Офлайн"]].map(([value, name]) =>
          <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{name}</button>)}
      </div>
      <div role="group" aria-label={camera ? "Вид каталога камер" : "Вид каталога экранов"}>
        <button aria-label="Сетка" aria-pressed={grid} title="Сетка" onClick={() => setGrid(true)}><AppstoreOutlined /><span>Сетка</span></button>
        <button aria-label="Список" aria-pressed={!grid} title="Список" onClick={() => setGrid(false)}><BarsOutlined /><span>Список</span></button>
      </div>
    </div>
    <div className="camera-picker-list" data-grid={grid} role="list" aria-label={title} aria-busy={loading}>
      {filtered.map(device => {
        const id = device.device_id;
        const active = device.status === "online" && !device.is_blocked;
        const custom = terminalNames[id] || device.description;
        const name = custom || (!camera && "Терминал № " + id) || `Камера ${id}`;
        return <div role="listitem" key={id}><button type="button" className="camera-picker-item"
          aria-current={selectedDevice?.device_id === id} disabled={device.is_blocked} onClick={() => onSelectDevice(device)}
          title={[name, terminalAddresses[id], device.sn].filter(Boolean).join(" · ")}>
          <span className="camera-picker-icon"><Icon /></span>
          <strong>{name}</strong>
          <span className="camera-presence" data-online={active} title="Связь с терминалом"><i />
            {device.is_blocked ? "Блокировка" : active ? "В сети" : "Офлайн"}</span>
          <small>{(custom || camera) && <>№ {id}　</>}{terminalAddresses[id] || device.sn}</small>
          {active && <PlayCircleOutlined />}
        </button></div>;
      })}
      {!filtered.length && <div className="camera-empty">
        <Icon />
        <p>{loading ? "Загрузка…" : camera ? "Нет подходящих камер" : "Нет подходящих экранов"}</p>
        {(query || filter !== "all") && <button onClick={() => { onQuery(""); setFilter("all"); }}>Сбросить фильтры</button>}
      </div>}
    </div>
    <footer>{camera ? "Выберите камеру для просмотра и настройки." : "Выберите компьютер, затем дисплей для просмотра или управления."}
      {onWall && " Видеостена позволяет наблюдать до четырёх трансляций сразу."}</footer>
  </div>;
}
