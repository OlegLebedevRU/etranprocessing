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
import { extensionInput, type AssistantExtension } from "./extensions";
import "./assistant.css";

type Action = {
  kind: string; extension_id?: string; device?: number; version?: number; loaded?: number; name?: string; groups?: number;
  services?: number; created?: number; created_name?: string; assigned?: boolean; period?: { start: string; end: string };
  license?: string; certificate?: string;
};
type Turn = { extension_id: string | null; extension_version: number | null; archived: boolean; id: string; thread: string; started: string; prompt: string; answer: string; actions: Action[] };
type History = { enabled: boolean; extensions: AssistantExtension[]; turns: Turn[] };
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
          <p>Проверьте срок сертификата или начните диагностику Windows. Для работы с приложениями выберите расширение в чате.</p>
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
export function Chat(device: Device) {
  const {number,org,online,os,profile} = device;
  const url = "/ai/devices/" + number;
  const [data,setData] = useState<History>();
  const [thread,select] = useState(() => crypto.randomUUID() as string);
  const [extensionId, setExtension] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const [prompt,compose] = useState("");
  const [pending,setPending] = useState("");
  const [error,fail] = useState("");
  const [reload,refresh] = useState(0);
  const [remote,setRemote] = useState<"disk"|"config">();
  const scroll = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const turns = data?.turns.filter(t => t.thread === thread) ?? [];
  const threads = Array.from(new Map(data?.turns.map(t => [t.thread,t])).values()).reverse();
  const catalog = data?.extensions ?? [];
  const active = catalog.find(item => item.id === extensionId && !item.denial);
  const archived = turns.some(t => t.archived !== false) || (!!extensionId && !active);
  const draft = extensionInput(prompt, catalog);
  const showPicker = picker || draft.mentioned;
  const config = active?.functions.includes("config");
  const quick = active?.examples ?? ["Когда истекает сертификат?", "Проверь состояние дисков и памяти Windows", "Как разобраться с медленной работой Windows?", "Как проверить причины разрывов связи?"];
  useEffect(() => {
    const controller = new AbortController();
    fail("");
    client.get<History>(url,{params:{org_id:org,profile},signal:controller.signal})
      .then(r => { if (!controller.signal.aborted) { setData(r.data); setRemote(undefined); } })
      .catch(e => { if (!controller.signal.aborted) fail(problem(e)); });
    return () => { controller.abort(); request.current?.abort(); };
  },[url,org,reload,profile]);
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; },[thread, turns.length, pending, remote]);
  function switchChat(id: string, extension: string | null = null, text = "") {
    select(id); setExtension(extension); compose(text); fail(""); setRemote(undefined); setPicker(false);
  }

  function choose(item: AssistantExtension, text = draft.question) {
    if (item.denial || request.current) return;
    if (active?.id !== item.id || archived) switchChat(crypto.randomUUID(), item.id, text);
    else { compose(text); setPicker(false); }
    input.current?.focus();
  }

  async function disconnect() {
    if (!data || request.current) return;
    setRemote(undefined);
    if (!turns.length) { switchChat(crypto.randomUUID()); return; }
    const controller = new AbortController();
    request.current = controller;
    setPending("Закрываю диалог…");
    try {
      await client.post(url + "/threads/" + thread + "/close", {}, {params:{org_id:org,profile},signal:controller.signal});
      if (controller.signal.aborted) return;
      setData({...data, turns:data.turns.map(t => t.thread === thread ? {...t,archived:true,actions:[]} : t)});
      switchChat(crypto.randomUUID());
    } catch (e) { if (!controller.signal.aborted) fail(problem(e)); }
    finally { request.current = null; setPending(""); }
  }

  async function submit(text:string, clone?:{id:string;name:string;assign:boolean}) {
    if (request.current || !data?.enabled || !text.trim() || archived) return;
    let targetThread = thread;
    let extension = extensionId;
    if (!clone && draft.mentioned) {
      if (!draft.selected || draft.selected.denial) {
        fail(draft.selected?.denial ?? "Выберите расширение из списка.");
        return;
      }
      extension = draft.selected.id;
      if (extension !== extensionId) targetThread = crypto.randomUUID();
      text = draft.question;
      switchChat(targetThread, extension, text);
      if (!text) { input.current?.focus(); return; }
    }
    setPicker(false);
    const controller = new AbortController();
    request.current = controller;
    setPending(clone ? "Создание копии…" : text); fail("");
    try {
      const r = await client.post<Turn>(clone ? url + "/clone/" + clone.id : url,
        clone ? {name:clone.name,assign:clone.assign} : {id:crypto.randomUUID(),thread:targetThread,extension_id:extension,sn:device.sn,prompt:text.trim()},
        {params:{org_id:org,profile},signal:controller.signal,timeout:70000});
      if (controller.signal.aborted) return;
      setData({...data,turns:clone ? data.turns.map(t => t.id===clone.id ? r.data : t) : [...data.turns,r.data]});
      if (!clone) compose("");
    } catch (e) { if (!controller.signal.aborted) fail(problem(e)); }
    finally { request.current = null; setPending(""); }
  }
  return <section className="ai-chat">
    <div className="ai-tools">
      <span>{online ? "В сети" : "Нет подтверждения связи"} · {os || "ОС неизвестна"}</span>
      <HistoryOutlined />
      <select aria-label="История диалогов" disabled={!!pending} value={thread} onChange={e=>switchChat(e.target.value, threads.find(t=>t.thread===e.target.value)?.extension_id)}>
        {!turns.length && <option value={thread}>Новый диалог</option>}
        {threads.map(t => <option key={t.thread} value={t.thread}>{t.archived ? "Архив · " : ""}{catalog.find(x=>x.id===t.extension_id)?.title ?? (t.extension_version ? "Базовый" : "Ранее")} · {formatDate(t.started)} · {t.prompt.slice(0,42)}</option>)}
      </select>
      <button disabled={!!pending} onClick={()=>switchChat(crypto.randomUUID())}><PlusOutlined /> Новый чат</button>
      <button disabled={!!pending} aria-label="Обновить историю" onClick={()=>{setRemote(undefined);setData(undefined);refresh(n=>n+1);}}><ReloadOutlined /></button>
    </div>
    <div className="ai-flow" ref={scroll} role="log">
      {!data && !error && <p>Загрузка истории…</p>}
      {data && !turns.length && <><h2>{active ? active.title : "Чем помочь с устройством №"+number+"?"}</h2>
        <p className="ai-topic">{active?.description ?? "Доступны диагностика Windows и срок сертификата. Для работы с приложением выберите расширение."}</p>
        <div className="ai-quick">{quick.map(q => <button key={q} onClick={()=>compose(q)} disabled={!!pending}>{q}</button>)}</div></>}
      {turns.map(t => <article key={t.id}>
        <div className="ai-question">{t.prompt}</div>
        <small>AI Assistant · {formatDate(t.started)}</small>
        <div className="ai-answer">{t.answer}</div>
        {t.actions.filter(a => !archived && (active?.functions.includes(a.kind) || ["disk","certificate","suggest"].includes(a.kind))).map((a,i) => <div className="ai-info" key={i}>
          {a.kind==="suggest" && catalog.filter(x=>x.id===a.extension_id && !x.denial).map(x=>
            <button key={x.id} disabled={!!pending} onClick={()=>choose(x,t.prompt)}>Подключить {x.title} и перенести вопрос</button>)}
          {a.kind==="clone" && <Clone action={a} number={number} disabled={!!pending || !data?.enabled}
            accept={(name,assign)=>submit(name,{id:t.id,name,assign})} />}
          {a.kind==="menu" && <MenuSummary action={a}/>}
          {a.kind==="certificate" && <>Сертификат · {formatDate(a.certificate)}</>}
          {a.kind==="expiry" && <>Лицензия · {formatDate(a.license)}<br/>Сертификат · {formatDate(a.certificate)}</>}
          {a.period && <>{({payments:"Платежи",balance:"Баланс",inkass:"Инкассации"} as Record<string,string>)[a.kind]} · {a.period.start} — {a.period.end}</>}
          {(a.kind==="disk" || a.kind==="config") && <button disabled={!device.remote} onClick={()=>setRemote(a.kind as "disk"|"config")}>{a.kind==="disk" ? "Проверка диска" : "Просмотр конфигурации"}</button>}
        </div>)}
      </article>)}
      {pending && <><div className="ai-question">{pending}</div><p role="status">Обрабатываю запрос…</p></>}
      {remote && !archived && (remote==="disk" || config) && <RemoteChecks thread={thread} extensionId={active?.id} key={remote} {...device} mode={remote} close={()=>setRemote(undefined)} compose={compose} />}
    </div>
    {error && <div role="alert">{error}</div>}
    <div className="ai-compose">
      {archived ? <div>Архив · только чтение <button onClick={()=>switchChat(crypto.randomUUID())}>Начать новый диалог</button></div> : <>
      {data && <div className="ai-modes">
        <button disabled={!!pending || !catalog.length} aria-expanded={showPicker} onClick={()=>{
          if (draft.mentioned) compose(draft.question);
          setPicker(!showPicker);
        }}><PlusOutlined /> Расширения</button>
        {active && <button className="ai-module" disabled={!!pending} onClick={()=>void disconnect()}
          aria-label={"Отключить "+active.title} title="Закрыть диалог и отменить неподтверждённые действия">{active.title} ×</button>}
        {device.remote && <><button onClick={()=>setRemote("disk")}>Диагностика Windows</button>
        {config && <button onClick={()=>setRemote("config")}>Конфигурация</button>}</>}
      </div>}
      {showPicker && <div className="ai-catalog" aria-label="Каталог расширений">
        {draft.matches.map(item=><button type="button" key={item.id} disabled={!!pending || !!item.denial}
          aria-pressed={item.id===extensionId} onClick={()=>choose(item)}>
          <strong>@{item.title}</strong><span>{item.description}</span>
          {item.denial && <small>{item.denial}</small>}
        </button>)}
        {!draft.matches.length && <span>Неизвестное расширение. Введите @ для просмотра каталога.</span>}
      </div>}
      {data && !data.enabled ? <p>Облачная модель пока не подключена для этой организации.</p> :
      <><div><textarea ref={input} rows={2} placeholder="Задайте вопрос или введите @ для выбора расширения" aria-label="Сообщение" maxLength={2000}
        value={prompt} disabled={!data || !!pending} onChange={e=>{compose(e.target.value); setPicker(false);fail("");}}
        onKeyDown={e=>{if(e.key==="Escape" && showPicker){compose(draft.question);setPicker(false);}
          if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void submit(prompt);}}}/>
        <button className="ai-primary" onClick={()=>void submit(prompt)} disabled={!prompt.trim() || !!pending || !data} aria-label="Отправить"><SendOutlined /></button></div>
        <small>Вопрос и сводки передаются в Yandex AI Studio. Не вводите секреты и персональные данные.</small></>}</>}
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
