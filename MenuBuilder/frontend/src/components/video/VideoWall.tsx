import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { AppstoreOutlined, CloseOutlined, DesktopOutlined, ExpandOutlined, FullscreenExitOutlined,
  FullscreenOutlined, MenuFoldOutlined, MenuUnfoldOutlined, MinusOutlined, PlusOutlined,
  ReloadOutlined, SearchOutlined, SwapOutlined, VideoCameraOutlined } from "@ant-design/icons";
import type { DeviceListItem } from "../../api/devices";
import { getDeviceInventory, getVideoWatchSnapshot } from "../../api/video";
import { StartQueue, WallStream, wallError, type WallPhase } from "../../utils/wallStream";
import { getDisplayName } from "./SourceSelector";
import { ProxyHelp } from "./ProxyHelp";
import "./VideoWall.css";

interface Props {
  camera: boolean;
  org: number;
  devices: DeviceListItem[];
  names: Record<number, string>;
  addresses: Record<number, string>;
  loading: boolean;
  refresh: () => void;
  query: string;
  onQuery: (query: string) => void;
  mobile: boolean;
  exit: () => void;
  handoff: RefObject<WallEntry | null>;
}

type Monitor = { source: string; label: string };
export type WallEntry = Monitor & { device: DeviceListItem; stream: WallStream };
type Tile = WallEntry & { name: string; phase: WallPhase; error?: string };
const labels = {
  queued: "В очереди", connecting: "Соединение…", waiting: "Ждём первый кадр",
  live: "В эфире", quiet: "Нет новых кадров", closing: "Остановка…", error: "Нет видео",
};

async function monitors(id: number): Promise<Monitor[]> {
  const { displays } = await getDeviceInventory(id, false);
  if (!displays?.length) {
    const snapshot = await getVideoWatchSnapshot(id, true, "desktop");
    return snapshot?.agent?.screen ? [{ source: "desktop:0", label: "Основной экран" }] : [];
  }
  return displays.flatMap((d, i) => d.policy === "denied" ? [] : [{
    source: `desktop:${d.id || d.desktop_id || i}`,
    label: [getDisplayName(d, i), d.resolution || (d.width && d.height && `${d.width}×${d.height}`)].filter(Boolean).join(" · "),
  }]);
}

function Picture({ tile }: { tile: Tile }) {
  const last = useRef(-1);
  return <video autoPlay muted playsInline disablePictureInPicture ref={tile.stream.attach}
    onLoadedData={() => tile.stream.frame()}
    onTimeUpdate={({ currentTarget: v }) => {
      const q = v.getVideoPlaybackQuality?.();
      const shown = q ? q.totalVideoFrames - q.droppedVideoFrames : v.currentTime;
      if (shown > 0 && last.current !== shown) {
        last.current = shown;
        tile.stream.frame();
      }
    }} />;
}

export function VideoWall({ camera, org, devices, names, addresses, mobile, loading, query, onQuery, refresh, exit, handoff }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [sidebar, setSidebar] = useState(!mobile);
  const [online, setOnline] = useState(true);
  const [full, setFull] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [closing, setClosing] = useState(false);
  const [focus, setFocus] = useState<number | null>(null);
  const peek = useRef<{ key: string; from: number | null; at: number } | null>(null);
  const [swap, setSwap] = useState<number | null>(null);
  const [choices, setChoices] = useState<Record<number, Monitor[]>>({});
  const [pending, setPending] = useState<number[]>([]);
  const [note, setNote] = useState("");
  const [queue] = useState(() => new StartQueue());
  const current = useRef<(Tile | null)[]>([]);
  const [slots, render] = useState(current.current);
  const requests = useRef(new Map<number, symbol>());
  const update = (next: (Tile | null)[]) => { current.current = next; render(next); };
  const count = slots.filter(Boolean).length;
  const live = slots.filter(t => t?.phase === "live").length;
  const zoom = focus !== null && slots[focus] && count > 1 ? focus : null;
  const cancelRequests = () => { requests.current.clear(); setPending([]); setChoices({}); };

  const listener = (stream: WallStream) => (phase: WallPhase, error?: string) => {
    if (current.current.some(t => t?.stream === stream))
      update(current.current.map(t => t?.stream === stream ? { ...t, phase, error } : t));
  };

  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    const entry = handoff.current;
    if (entry) {
      handoff.current = null;
      current.current = [{ ...entry, phase: "waiting", name: names[entry.device.device_id] }];
      entry.stream.listen(listener(entry.stream));
    }
    const changed = () => setFull(document.fullscreenElement === root.current);
    const hide = () => {
      cancelRequests();
      current.current.forEach(t => t?.stream.pageHide());
    };
    document.addEventListener("fullscreenchange", changed);
    window.addEventListener("pagehide", hide);
    return () => {
      document.removeEventListener("fullscreenchange", changed);
      window.removeEventListener("pagehide", hide);
      requests.current.clear();
      mounted.current = false;
      // StrictMode remounts effects synchronously, retaining the same live tile.
      queueMicrotask(() => {
        if (mounted.current) return;
        const tiles = current.current;
        current.current = [];
        tiles.forEach(t => void t?.stream.close());
      });
    };
  }, []);

  function select(index: number) {
    peek.current = null;
    if (swap !== null) {
      const next = [...current.current];
      [next[swap], next[index]] = [next[index], next[swap]];
      update(next);
      setSwap(null);
    } else setFocus(current.current.filter(Boolean).length > 1 ? index : null);
    if (mobile) setSidebar(false);
  }

  useEffect(() => {
    const release = (e?: KeyboardEvent) => {
      const held = peek.current;
      if (!held || (e && e.key !== held.key)) return;
      peek.current = null;
      if (!e || performance.now() - held.at >= 320) {
        setFocus(held.from !== null && current.current[held.from] ? held.from : null);
      }
    };
    const blur = () => release();
    const key = (e: KeyboardEvent) => {
      if (e.code === "KeyK" && (e.ctrlKey || e.metaKey) && !confirm && !closing && !full) {
        e.preventDefault();
        setSidebar(true);
        requestAnimationFrame(() => root.current?.querySelector("input")?.select());
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey || e.repeat || closing || e.defaultPrevented) return;
      if (e.key === "Escape") {
        peek.current = null;
        if (confirm) setConfirm(false);
        else if (mobile && sidebar) setSidebar(false);
        else if (swap !== null) setSwap(null);
        else setFocus(null);
        return;
      }
      if (confirm || (e.target as HTMLElement)?.closest?.("input,textarea,[contenteditable=true]")) return;
      const i = Number(e.key) - 1;
      if (slots[i]) {
        select(i);
        if (swap === null) peek.current = { key: e.key, from: zoom, at: performance.now() };
      }
      if (e.key === "0") { peek.current = null; setFocus(null); setSwap(null); }
    };
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", release);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", blur);
    };
  });

  function add(device: DeviceListItem, monitor: Monitor, retry?: Tile) {
    const list = [...current.current];
    const existing = list.findIndex(t => t && (t.device.device_id === device.device_id || (device.sn && device.sn === t.device.sn)));
    if (existing >= 0 && list[existing] !== retry) { select(existing); return; }
    if (retry && existing < 0) return;
    if (device.is_blocked || device.status !== "online" || closing) return;
    const empty = list.indexOf(null);
    const index = existing >= 0 ? existing : empty >= 0 ? empty : list.length;
    if (index >= 4) { setNote("Четыре области заняты. Сначала остановите одну трансляцию."); return; }
    const stream = new WallStream(device.device_id, monitor.source, () => {}, org);
    stream.listen(listener(stream));
    list[index] = { ...monitor, device, stream, phase: "queued", name: names[device.device_id] };
    update(list);
    peek.current = null;
    setFocus(null);
    setSwap(null);
    setNote("");
    if (mobile) setSidebar(false);
    void queue.enqueue(stream.start);
  }

  async function pick(device: DeviceListItem) {
    const id = device.device_id;
    const existing = current.current.findIndex(t => t?.device.device_id === id);
    if (existing >= 0) { select(existing); return; }
    if (requests.current.delete(id)) { setPending([...requests.current.keys()]); return; }
    if (choices[id]) {
      setChoices(prev => { const next = { ...prev }; delete next[id]; return next; });
      return;
    }
    if (count + requests.current.size >= 4) { setNote("Все области заняты. Сначала остановите одну трансляцию."); return; }
    if (camera) {
      add(device, { source: "camera:cam:ip000001", label: addresses[id] || (names[id] ? "" : "Камера") });
      return;
    }
    setNote("");
    const token = Symbol();
    requests.current.set(id, token);
    setPending([...requests.current.keys()]);
    try {
      const options = await monitors(id);
      if (requests.current.get(id) !== token) return;
      if (!options.length) setNote(`ПК ${id} · нет доступных дисплеев`);
      else if (options.length === 1) add(device, options[0]);
      else setChoices(prev => ({ ...prev, [id]: options }));
    } catch (error) {
      if (requests.current.get(id) === token) setNote(`ПК ${id} · ${wallError(error)}`);
    } finally {
      if (requests.current.get(id) === token) {
        requests.current.delete(id);
        setPending([...requests.current.keys()]);
      }
    }
  }

  async function remove(tile: Tile) {
    setNote("");
    peek.current = null;
    setSwap(null);
    await tile.stream.close();
    const next = current.current.map(t => t?.stream === tile.stream ? null : t);
    while (next.length && !next.at(-1)) next.pop();
    update(next);
    setFocus(i => i !== null && next[i] && next.filter(Boolean).length > 1 ? i : null);
  }

  async function leave() {
    setClosing(true);
    cancelRequests();
    await Promise.all(current.current.map(t => t?.stream.close()));
    if (root.current && document.fullscreenElement === root.current) await document.exitFullscreen().catch(() => {});
    if (root.current) exit();
  }

  const available = devices.filter(d => !online || d.status === "online" || slots.some(t => t?.device.device_id === d.device_id));
  const tree = sidebar && !full;
  const grid = zoom === null ? slots.length : count;
  const toggleFull = async () => {
    try {
      if (full) await document.exitFullscreen();
      else await root.current?.requestFullscreen();
    } catch { setNote("Браузер не разрешил полноэкранный режим"); }
  };

  return <div ref={root} className="video-wall" data-channel={camera ? "camera" : "desktop"} data-mobile={mobile}>
    <header inert={confirm}>
      {!full && <button aria-expanded={tree} title={camera ? "Список камер" : "Список компьютеров"} onClick={() => setSidebar(!sidebar)}>
        {tree ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}<span>{camera ? "Камеры" : "Экраны"}</span>
      </button>}
      <strong>Видеостена</strong>
      <span className="dw-count" aria-live="polite">{live} из 4 <span>в эфире</span></span>
      <div className="dw-tools">
        {slots.includes(null) && zoom === null && <button title="Убрать пустые области"
          onClick={() => { update(slots.filter(Boolean)); setSwap(null); }}><AppstoreOutlined /> <span>Собрать</span></button>}
        {zoom !== null && <button className="dw-accent" onClick={() => setFocus(null)} title="Вернуть сетку (0)">
          <AppstoreOutlined /> <span>Вся стена</span></button>}
        {!mobile && <ProxyHelp />}
        {document.fullscreenEnabled && <button title={full ? "Выйти из полного экрана" : "На весь экран"}
          onClick={toggleFull}>{full ? <FullscreenExitOutlined /> : <FullscreenOutlined />}</button>}
        <button title="Закрыть стену" onClick={() => count || pending.length ? setConfirm(true) : void leave()}>
          <CloseOutlined /><span>Закрыть</span>
        </button>
      </div>
    </header>
    <div className="dw-body" inert={confirm}>
      {tree && mobile && <button className="dw-shade" aria-label="Скрыть список" onClick={() => setSidebar(false)} />}
      {tree && <aside aria-label={camera ? "Камеры" : "Компьютеры"}>
        <label><SearchOutlined /><input type="search" value={query} placeholder="Номер, имя или адрес"
          aria-label={camera ? "Поиск камер" : "Поиск компьютеров"}
          onKeyDown={e => {
            const d = available[0];
            if (e.key === "Enter" && available.length === 1 && d.status === "online" && !d.is_blocked) void pick(d);
          }} onChange={e => onQuery(e.target.value)} /></label>
        <div className="dw-filters">
          <button aria-pressed={online} onClick={() => setOnline(true)}>В сети</button>
          <button aria-pressed={!online} onClick={() => setOnline(false)}>Все</button>
          <button title="Обновить список" disabled={loading} onClick={() => { cancelRequests(); refresh(); }}><ReloadOutlined spin={loading} /></button>
        </div>
        <div className="dw-list">
          {available.map(d => {
            const id = d.device_id;
            const i = slots.findIndex(t => t?.device.device_id === id);
            const disabled = i < 0 && (d.is_blocked || d.status !== "online");
            const waiting = pending.includes(id);
            return <div key={id}>
              <button className="dw-pc" data-active={i >= 0} disabled={disabled}
                title={i >= 0 ? "Перейти к трансляции" : waiting ? "Отменить" : addresses[id] || (camera ? "Добавить камеру" : "Добавить экран")}
                onClick={() => void pick(d)}>
                <b>{i >= 0 ? i + 1 : camera ? <VideoCameraOutlined /> : <DesktopOutlined />}</b>
                <span>{id}<small>{disabled ? "Недоступен" : waiting ? "Поиск дисплеев…" : names[id] || addresses[id] || d.sn}</small></span>
                {i >= 0 ? <ExpandOutlined /> : waiting ? <CloseOutlined /> : choices[id] ? <MinusOutlined /> : <PlusOutlined />}
              </button>
              {i < 0 && !disabled && choices[id]?.map(m => <button key={m.source} className="dw-monitor"
                onClick={() => add(d, m)}>{m.label}</button>)}
            </div>;
          })}
          {!available.length && <p>{loading ? "Загрузка…" : camera ? "Нет подходящих камер" : "Нет подходящих компьютеров"}</p>}
        </div>
        <small>Только просмотр · время каждого потока учитывается отдельно</small>
      </aside>}
      <section className="dw-stage" aria-label="Области наблюдения">
        {note && <button className="dw-note" role="status" onClick={() => setNote("")}>{note} <CloseOutlined /></button>}
        {!count ? <div className="dw-welcome">
          <div className="dw-symbol" aria-hidden>{[1,2,3,4].map(n => <i key={n} />)}</div>
          <h2>Соберите свою стену</h2>
          <p>Выберите до четырёх {camera ? "камер" : "ПК"} в общем списке.<br />Нажмите на видео, чтобы приблизить его, сохранив остальные в поле зрения.</p>
          <button className="dw-accent" onClick={() => {
            if (full) void toggleFull();
            setSidebar(true);
            requestAnimationFrame(() => root.current?.querySelector("input")?.focus());
          }}><PlusOutlined /> {camera ? "Выбрать камеру" : "Выбрать экран"}</button>
        </div> : <div className="dw-layout" data-size={grid} data-zoom={zoom !== null} data-swap={swap !== null}>
          {slots.map((t, i) => {
            if (!t) return zoom !== null ? null : <button className="dw-hole" key={`empty-${i}`}
              onClick={() => { if (swap !== null) select(i); else { if (full) void toggleFull(); setSidebar(true); } }}>
              {i+1} · {swap !== null ? "Переместить сюда" : "Свободно"}</button>;
            const id = t.device.device_id;
            const big = zoom === i;
            return <article key={id} data-main={big} data-phase={t.phase} data-moving={swap === i}>
              <div className="dw-title">
                <b>{i+1}</b><strong title={`${id} · ${t.name || ""} · ${t.label}`}>{id} {t.name}</strong>
                <span className="dw-display">{t.label}</span>
                <span className="dw-status" title={labels[t.phase]}><i />{t.phase === "live" ? "" : labels[t.phase]}</span>
                {slots.length > 1 && zoom === null && <button title="Поменять местами" aria-pressed={swap === i}
                  onClick={() => setSwap(swap === i ? null : i)}><SwapOutlined /></button>}
                <button title={`Остановить ${camera ? "камеру" : "экран"} ${id}`} disabled={t.phase === "closing"} onClick={() => void remove(t)}><CloseOutlined /></button>
              </div>
              <button className="dw-picture" aria-label={`${big ? "Вернуть в сетку" : "Приблизить"} ${camera ? "камеру" : "ПК"} ${id}`}
                onClick={() => swap !== null || !big ? select(i) : setFocus(null)}>
                <Picture tile={t} />
                {t.phase !== "live" && t.phase !== "quiet" && <span className="dw-state">
                  {t.phase !== "error" && <ReloadOutlined spin />} {t.error || labels[t.phase]}
                </span>}
              </button>
              {t.phase === "error" && <button className="dw-retry" onClick={() => add(t.device,
                { source: t.source, label: t.label }, t)}><ReloadOutlined /> Повторить</button>}
            </article>;
          })}
        </div>}
        {count > 0 && !mobile && <footer>
          {swap !== null ? <>Выберите вторую область <button onClick={() => setSwap(null)}>Отмена</button></> :
            <><span>Только наблюдение</span><span><kbd>1</kbd> – <kbd>4</kbd> Фокус · удерживайте для быстрого просмотра　 <kbd>0</kbd> Сетка</span></>}
        </footer>}
      </section>
    </div>
    {confirm && <div className="dw-modal" role="dialog" aria-modal aria-label="Закрыть стену">
      <div><h3>Завершить наблюдение?</h3><p>Все трансляции этой стены остановятся. Запуски в очереди будут отменены.</p>
        <button autoFocus disabled={closing} onClick={() => setConfirm(false)}>Продолжить просмотр</button>
        <button className="dw-end" disabled={closing} onClick={() => void leave()}>{closing ? "Останавливаю…" : "Остановить все"}</button>
      </div>
    </div>}
  </div>;
}
