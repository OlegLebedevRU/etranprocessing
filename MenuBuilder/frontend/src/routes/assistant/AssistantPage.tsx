import { useEffect, useRef, useState } from "react";
import type { NavigationProfile } from "../../utils/navigationProfile";
import { useOutletContext, useSearchParams } from "react-router";
import { HistoryOutlined, PlusOutlined, RobotOutlined, SendOutlined, BarChartOutlined, ReloadOutlined } from "@ant-design/icons";
import client from "../../api/client";
import { loadDeviceDirectory } from "../../api/deviceDirectory";
import { useSession } from "../../session/SessionContext";
import { linkedDevice } from "../../utils/deviceSelection";
import { TerminalPanel, useTerminalPanel, type Directory } from "../devices/TerminalPanel";
import { systemOf } from "../devices/DeviceConsoleTab";
import { RemoteChecks } from "./RemoteChecks";
import "./assistant.css";

type Action = {
  kind: string; device?: number; version?: number; loaded?: number; name?: string; groups?: number;
  services?: number; created?: number; created_name?: string; assigned?: boolean; period?: { start: string; end: string };
  license?: string; certificate?: string; l4desk_paid_until?: string;
};
type Turn = { id: string; thread: string; started: string; prompt: string; answer: string; actions: Action[] };
type History = { enabled: boolean; classic: boolean; turns: Turn[] };
type Stats = { messages: number; done: number; attempts: number; input: number; output: number; unknown: number };
const formatDate = (s?: string) => s ? new Date(s).toLocaleString("ru-RU") : "нет данных";
function problem(error: unknown) {
  const d = (error as {response?: {data?: {detail?: unknown}}}).response?.data?.detail;
  return typeof d === "string" ? d : "Не удалось получить ответ. Проверьте историю перед повтором.";
}

export default function AssistantPage() {
  const { user } = useSession();
  const profile = useOutletContext<NavigationProfile>();
  if (!user?.org_id || ![1, 3, 5].includes(user.role_id ?? 0)) return <p>Выберите организацию с доступом к ассистенту.</p>;
  return <Workspace key={JSON.stringify([user.org_id, user.sub, user.session_id, user.role_id, profile])} profile={profile}
    org={Number(user.org_id)} session={user.session_id ?? ""} admin={user.role_id === 1} />;
}

function Workspace({ org, session, admin, profile }: { profile: NavigationProfile; org: number; session: string; admin: boolean }) {
  const [params, navigate] = useSearchParams();
  const panel = useTerminalPanel();
  const [directory, setDirectory] = useState<Directory>();
  const [error, setError] = useState("");
  const [reload, refresh] = useState(0);
  const [stats, showStats] = useState(false);
  const selected = linkedDevice(directory?.devices ?? [], params);
  const collapse = panel.collapseMobile;
  useEffect(() => {
    if (selected) collapse();
  }, [selected?.device_id]);
  useEffect(() => {
    const controller = new AbortController();
    setError(""); setDirectory(undefined);
    loadDeviceDirectory(org, "console", controller.signal)
      .then(data => { if (!controller.signal.aborted) setDirectory(data); })
      .catch(() => { if (!controller.signal.aborted) setError("Список устройств недоступен"); });
    return () => controller.abort();
  }, [org, reload]);
  const settings = selected && directory?.settings.get(selected.device_id);
  return <div className="console-page ai-page">
    <div className="cp-bar">{panel.toggle}<strong><RobotOutlined /> AI Assistant</strong>
      {selected && <span>№{selected.device_id} · {settings?.note || settings?.address || selected.sn}</span>}
      {admin && <button aria-pressed={stats} onClick={() => showStats(!stats)}><BarChartOutlined /> Статистика</button>}
    </div>
    {stats && <Usage org={org} />}
    <div className="cp-body">
      <TerminalPanel panel={panel} directory={directory} loading={!directory && !error} selected={selected?.device_id}
        system={systemOf} reload={() => refresh(n => n + 1)}
        select={id => { navigate({device_id:String(id)}); panel.collapseMobile(); }} />
      {selected && settings && settings.sn === selected.sn ?
        <Chat profile={profile} key={selected.device_id + "-" + selected.sn} org={org} number={selected.device_id} session={session}
          sn={selected.sn} os={systemOf(selected)} online={selected.status === "online"} remote={
            selected.status === "online" && !selected.is_blocked && !settings.iot_blocked &&
            settings.subscription?.allowed !== false && systemOf(selected) === "windows"} /> :
        <section className="ai-welcome"><RobotOutlined /><h2>{error || (!directory ? "Загрузка устройств…" :
          selected === undefined ? "Выберите устройство" : "Устройство недоступно")}</h2>
          <p>{profile === "classic" ? "Проверьте сроки, разберите отчёт или создайте копию меню." : "Проверьте срок сертификата или начните диагностику Windows."} Действия зависят от прав и состояния терминала.</p>
          <button onClick={error ? () => refresh(n => n + 1) : panel.find}>{error ? "Повторить" : "Найти устройство · Ctrl K"}</button>
        </section>}
    </div>
  </div>;
}

function Usage({org}: {org:number}) {
  const [days, setDays] = useState(1);
  const [data, setData] = useState<Record<string, Stats>>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setData(undefined); setFailure("");
    client.get("/ai/usage", {params:{org_id:org,days},signal:controller.signal})
      .then(r => { if (!controller.signal.aborted) setData(r.data); })
      .catch(e => { if (!controller.signal.aborted) setFailure(problem(e)); });
    return () => controller.abort();
  },[days,org]);
  return <div className="ai-info">Организация №{org} · за последние <select aria-label="Период статистики" value={days} onChange={e => setDays(+e.target.value)}>
    {[1,7,30].map(n => <option value={n} key={n}>{n} сут.</option>)}</select>
    {failure || (!data ? " Загрузка…" : !Object.keys(data).length ? " Нет запросов" : Object.entries(data).map(([m,s]) =>
      <div key={m}>{m} · ответов {s.done} из {s.messages} · обращений к модели {s.attempts} · вход {s.input} · выход {s.output} токенов · без счётчика {s.unknown}</div>))}
  </div>;
}

type Device = { profile: NavigationProfile; number: number; org: number; session: string; sn: string; remote: boolean; os: string; online: boolean };
function Chat(device: Device) {
  const {number,org,online,os,profile} = device;
  const url = "/ai/devices/" + number;
  const [data,setData] = useState<History>();
  const [thread,select] = useState(() => crypto.randomUUID() as string);
  const [prompt,compose] = useState("");
  const [pending,setPending] = useState("");
  const [error,fail] = useState("");
  const [reload,refresh] = useState(0);
  const [remote,setRemote] = useState<"disk"|"config">();
  const scroll = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const turns = data?.turns.filter(t => t.thread === thread) ?? [];
  const threads = Array.from(new Map(data?.turns.map(t => [t.thread,t])).values()).reverse();
  useEffect(() => {
    const controller = new AbortController();
    fail("");
    client.get<History>(url,{params:{org_id:org,profile},signal:controller.signal})
      .then(r => { if (!controller.signal.aborted) { setData(r.data); select(r.data.turns.at(-1)?.thread ?? crypto.randomUUID()); } })
      .catch(e => { if (!controller.signal.aborted) fail(problem(e)); });
    return () => { controller.abort(); request.current?.abort(); };
  },[url,org,reload,profile]);
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; },[thread, turns.length, pending, remote]);
  function switchChat(id:string) { select(id); compose(""); fail(""); setRemote(undefined); }
  async function submit(text:string, clone?:{id:string;name:string;assign:boolean}) {
    if (request.current || !data?.enabled || !text.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(clone ? "Создание копии…" : text); fail("");
    try {
      const r = await client.post<Turn>(clone ? url + "/clone/" + clone.id : url,
        clone ? {name:clone.name,assign:clone.assign} : {id:crypto.randomUUID(),thread,sn:device.sn,prompt:text.trim()},
        {params:{org_id:org,profile},signal:controller.signal,timeout:70000});
      if (controller.signal.aborted) return;
      setData({...data,turns:clone ? data.turns.map(t => t.id===clone.id ? r.data : t) : [...data.turns,r.data]});
      if (!clone) compose("");
    } catch (e) { if (!controller.signal.aborted) fail(problem(e)); }
    finally { request.current = null; setPending(""); }
  }
  const classic = profile === "classic" && data?.classic === true;
  const quick = classic ? ["Когда истекают лицензия и сертификат?",
    "Покажи платежи по дням за последние 7 дней", "Когда была последняя инкассация за месяц?",
    "Создай копию текущего меню", "Сравни меню с терминалом №"] : ["Когда истекает сертификат?", "Проверь состояние дисков и памяти Windows", "Как разобраться с медленной работой Windows?", "Как проверить причины разрывов связи?"];
  return <section className="ai-chat">
    <div className="ai-tools">
      <span>{online ? "В сети" : "Нет подтверждения связи"} · {os || "ОС неизвестна"}</span>
      <HistoryOutlined />
      <select aria-label="История диалогов" disabled={!!pending} value={thread} onChange={e=>switchChat(e.target.value)}>
        {!turns.length && <option value={thread}>Новый диалог</option>}
        {threads.map(t => <option key={t.thread} value={t.thread}>{formatDate(t.started)} · {t.prompt.slice(0,42)}</option>)}
      </select>
      <button disabled={!!pending} onClick={()=>switchChat(crypto.randomUUID())}><PlusOutlined /> Новый чат</button>
      <button disabled={!!pending} aria-label="Обновить историю" onClick={()=>refresh(n=>n+1)}><ReloadOutlined /></button>
    </div>
    <div className="ai-flow" ref={scroll} role="log">
      {!data && !error && <p>Загрузка истории…</p>}
      {data && !turns.length && <><h2>Чем помочь с терминалом №{number}?</h2>
        <div className="ai-quick">{quick.map(q => <button key={q} onClick={()=>compose(q)} disabled={!!pending}>{q}</button>)}</div></>}
      {turns.map(t => <article key={t.id}>
        <div className="ai-question">{t.prompt}</div>
        <small>AI Assistant · {formatDate(t.started)}</small>
        <div className="ai-answer">{t.answer}</div>
        {t.actions.filter(a => classic || a.kind==="disk" || a.kind==="certificate").map((a,i) => <div className="ai-info" key={i}>
          {a.kind==="clone" && <Clone action={a} number={number} disabled={!!pending || !data?.enabled}
            accept={(name,assign)=>submit(name,{id:t.id,name,assign})} />}
          {a.kind==="menu" && <MenuSummary action={a}/>}
          {a.kind==="certificate" && <>Сертификат · {formatDate(a.certificate)}</>}
          {a.kind==="expiry" && <>{a.l4desk_paid_until && <>Подписка L4Desk · {formatDate(a.l4desk_paid_until)}<br/></>}Лицензия · {formatDate(a.license)}<br/>Сертификат · {formatDate(a.certificate)}</>}
          {a.period && <>{({payments:"Платежи",balance:"Баланс",inkass:"Инкассации"} as Record<string,string>)[a.kind]} · {a.period.start} — {a.period.end}</>}
          {(a.kind==="disk" || a.kind==="config") && <button disabled={!device.remote} onClick={()=>setRemote(a.kind as "disk"|"config")}>{a.kind==="disk" ? "Проверка диска" : "Просмотр конфигурации"}</button>}
        </div>)}
      </article>)}
      {pending && <><div className="ai-question">{pending}</div><p role="status">Обрабатываю запрос…</p></>}
      {remote && (remote==="disk" || classic) && <RemoteChecks key={remote} {...device} mode={remote} close={()=>setRemote(undefined)} compose={compose} />}
    </div>
    {error && <div role="alert">{error}</div>}
    <div className="ai-compose">
      {data && device.remote && <div><button onClick={()=>setRemote("disk")}>Диагностика Windows</button>
        {classic && <button onClick={()=>setRemote("config")}>Конфигурация</button>}</div>}
      {data && !data.enabled ? <p>Облачная модель пока не подключена для этой организации.</p> :
      <><div><textarea rows={2} placeholder="Задайте вопрос об устройстве" aria-label="Сообщение" maxLength={2000}
        value={prompt} disabled={!data || !!pending} onChange={e=>compose(e.target.value)}
        onKeyDown={e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void submit(prompt);}}}/>
        <button className="ai-primary" onClick={()=>void submit(prompt)} disabled={!prompt.trim() || !!pending || !data} aria-label="Отправить"><SendOutlined /></button></div>
        <small>Вопрос и сводки передаются в Yandex AI Studio. Не вводите секреты и персональные данные.</small></>}
    </div>
  </section>;
}

function MenuSummary({action:a}:{action:Action}) {
  return <div>№{a.device} · {a.name} · версия {a.version} · загружена {a.loaded ?? "неизвестно"} · групп {a.groups} · услуг {a.services}</div>;
}

function Clone({action,number,accept,disabled}:{action:Action;number:number;accept:(name:string,assign:boolean)=>void;disabled:boolean}) {
  const [name,edit] = useState((action.name ?? "").slice(0,125) + " — копия " + number);
  const [assign,setAssign] = useState(false);
  if (action.created) return <div>Создано «{action.created_name}» · {action.assigned ? "назначено №"+number : "без назначения"}</div>;
  return <><MenuSummary action={action}/>
    <input aria-label="Название копии" value={name} onChange={e=>edit(e.target.value)} maxLength={160} />
    <label><input type="checkbox" checked={assign} onChange={e=>setAssign(e.target.checked)}/> Заменить назначенное меню №{number}</label>
    <button className="ai-primary" disabled={disabled || !name.trim()} onClick={()=>accept(name.trim(),assign)}>{assign ? "Создать и назначить" : "Создать копию"}</button></>;
}
