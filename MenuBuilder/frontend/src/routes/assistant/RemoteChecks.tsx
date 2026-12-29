import { useEffect, useRef, useState } from "react";
import client from "../../api/client";
import { diskHealth, inspectConfig, roots } from "./diagnostics";
import type { FmEntry } from "../../api/fileManager";

type Props = {
  mode: "disk" | "config"; number: number; sn: string; org: number; session: string;
  thread: string; extensionId?: string; profile: string;
  compose: (text: string) => void; close: () => void;
};

export function RemoteChecks({mode, thread, extensionId, profile, number, sn, org, session, compose, close}: Props) {
  const [root, setRoot] = useState(roots[0]);
  const [files, list] = useState<FmEntry[]>();
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [result, show] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  async function run(name?: string) {
    if (controller.current) return;
    const c = new AbortController();
    controller.current = c;
    setBusy(true); show(""); fail("");
    try {
      if (mode === "disk") show(await diskHealth(number, sn, org, session, c.signal));
      else {
        const access = await client.get<{sn: string}>("/ai/devices/" + number + "/config-access", {
          params: {org_id: org, profile, thread, extension_id: extensionId}, signal: c.signal,
        });
        if (access.data.sn !== sn) throw Error("device changed");
        const data = await inspectConfig(number, root, c.signal, name);
        list(data.files); setMore(!!data.more); show(data.text ?? "");
      }
    } catch (e) {
      fail(mode==="disk" && e instanceof Error ? e.message :
        e instanceof Error && (e.message==="directory" || e.message==="root") ?
        "Каталог не найден или недоступен. Выберите другой путь на диске C или D." :
        "Проверка не завершена. Проверьте права, доступные каталоги и занятость сеанса в разделе «Файлы».");
    } finally { controller.current = null; setBusy(false); }
  }
  return <div className="ai-info">
    <strong>{mode==="disk" ? "Диски и память Windows" : "Файлы конфигурации"} · №{number}</strong>
    <p>Проверка использует время {mode==="disk" ? "консоли" : "файлового менеджера"}. Сеанс закроется после операции.</p>
    {mode==="config" && <><p>XML, TXT и CONFIG до 32 КиБ. Просмотр только в браузере. В файле могут остаться секреты.</p>
      <select aria-label="Каталог" disabled={busy} value={root} onChange={e=>{setRoot(e.target.value);list(undefined);show("");setMore(false);}}>
        {roots.map(r=><option key={r}>{r}</option>)}
      </select></>}
    <button className="ai-primary" disabled={busy} onClick={()=>void run()}>{busy ? "Подключение…" : mode==="disk" ? "Запустить проверку" : "Показать файлы"}</button>
    <button onClick={close}>Закрыть</button>
    {error && <div role="alert">{error}</div>}
    {files && !files.length && <div>Подходящие файлы не найдены</div>}
    {files?.map(f=><button key={f.name} disabled={busy} onClick={()=>void run(f.name)}>{f.name} · {f.size_bytes} Б</button>)}
    {more && <p>Показана первая страница каталога. Остальные файлы доступны в файловом менеджере.</p>}
    {result && <pre>{result}</pre>}
    {result && mode==="disk" && <button onClick={()=>compose("Оцени эти показатели Windows, расскажи о рисках и недостающих данных.\n"+result)}>Добавить показатели в вопрос</button>}
  </div>;
}
