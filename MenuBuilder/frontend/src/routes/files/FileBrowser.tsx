import { useEffect, useRef, useState } from "react";
import {
  ArrowDownOutlined, ArrowLeftOutlined, ArrowRightOutlined, ArrowUpOutlined, DownloadOutlined,
  FileOutlined, FolderFilled, HddOutlined, ReloadOutlined, SearchOutlined, UploadOutlined,
} from "@ant-design/icons";
import { MAX_FM_BYTES, type FmEntry } from "../../api/fileManager";
import { fmJoin, fmParent } from "./navigation";

type Props = {
  path: string; roots: string[]; entries: FmEntry[]; offset: number; more: boolean;
  disabled: boolean; writable: boolean; selected?: string; select: (name?: string) => void;
  browse: (path: string, offset?: number) => void; back?: () => void; forward?: () => void;
  transfer: (kind: "upload" | "download", target: string, file?: File) => void;
};

const names = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
const units = ["Б", "КиБ", "МиБ", "ГиБ", "ТиБ"];
function size(bytes: number) {
  const i = Math.max(0, Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10)));
  return (bytes / 1024 ** i).toLocaleString("ru", { maximumFractionDigits: 1 }) + " " + units[i];
}

export function FileBrowser({ path, roots, entries, offset, more, disabled, writable, selected, select, browse, back, forward, transfer }: Props) {
  const [sort, setSort] = useState({ column: "name", direction: 1 });
  const [filter, setFilter] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const up = () => browse(fmParent(path, roots));
  const refresh = () => browse(path, offset);
  const q = filter.trim().toLowerCase();
  const visible = entries.filter(d => d.name.toLowerCase().includes(q)).sort((a, b) => {
    if (a.directory !== b.directory) return a.directory ? -1 : 1;
    const bytes = sort.column === "bytes" ? a.size_bytes - b.size_bytes : 0;
    return sort.direction * (bytes || names.compare(a.name, b.name));
  });
  const current = visible.find(item => item.name === selected);
  const parents: string[] = [];
  for (let p = path; p; p = fmParent(p, roots)) parents.unshift(p);

  useEffect(() => {
    setFilter("");
    if (address.current) address.current.value = path;
    scroll.current?.scrollTo(0, 0);
  }, [path, offset, entries]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (disabled || e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && e.code === "KeyF" && path) {
        e.preventDefault(); search.current?.select();
      } else if (e.altKey && e.code === "KeyD") {
        e.preventDefault(); address.current?.select();
      } else if (!(e.target instanceof HTMLInputElement)) {
        if (e.altKey && e.key === "ArrowLeft") { e.preventDefault(); back?.(); }
        if (e.altKey && e.key === "ArrowRight") { e.preventDefault(); forward?.(); }
        if (path && (e.key === "Backspace" || (e.altKey && e.key === "ArrowUp"))) { e.preventDefault(); up(); }
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  function heading(column: string, title: string) {
    const active = sort.column === column;
    return <th aria-sort={!active ? "none" : sort.direction === 1 ? "ascending" : "descending"}>
      <button disabled={disabled} title="Сортировка на текущей странице"
        onClick={() => setSort({ column, direction: active ? -sort.direction : 1 })}>
        {title}{active && (sort.direction === 1 ? <ArrowUpOutlined /> : <ArrowDownOutlined />)}
      </button>
    </th>;
  }

  return <>
    <div className="cp-bar fm-path">
      <button title="Назад (Alt ←)" disabled={disabled || !back} onClick={back}><ArrowLeftOutlined /></button>
      <button title="Вперёд (Alt →)" disabled={disabled || !forward} onClick={forward}><ArrowRightOutlined /></button>
      <button aria-label="Вверх" title="Вверх (Alt ↑)" disabled={disabled || !path} onClick={up}><ArrowUpOutlined /></button>
      <form onSubmit={e => { e.preventDefault(); if (!disabled) browse(address.current!.value); }}>
        <input ref={address} disabled={disabled} defaultValue={path} aria-label="Путь к каталогу" placeholder="Путь к каталогу"
          autoComplete="off" spellCheck={false} onFocus={e => e.currentTarget.select()}
          onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.currentTarget.value = path; e.currentTarget.blur(); } }} />
      </form>
      <button title="Обновить каталог" aria-label="Обновить каталог" disabled={disabled || !path} onClick={refresh}><ReloadOutlined /></button>
      <input hidden ref={input} type="file" disabled={disabled || !writable || !path} onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file && path && writable && !disabled) transfer("upload", fmJoin(path, file.name), file);
      }} />
      <button className="fm-upload" aria-label="Загрузить файл" title={writable ? "Загрузить файл без перезаписи" : "Доступно только чтение"}
        disabled={disabled || !path || !writable} onClick={() => input.current?.click()}><UploadOutlined /><span className="fm-wide">Загрузить файл</span></button>
    </div>
    {!path ? <div className="fm-roots">
      <h2>Диски и каталоги</h2>
      {!roots.length && <p>Нет доступных дисков или каталогов</p>}
      {roots.map(root => <button key={root} aria-label={root} disabled={disabled} onClick={() => browse(root)}><HddOutlined />{root}</button>)}
    </div> : <>
      <div className="fm-tools">
        <nav aria-label="Каталоги">
          <button disabled={disabled} onClick={() => browse("")}>Диски</button>
          {parents.map((p, index) => <button key={p} title={p} disabled={disabled || p === path} onClick={() => browse(p)}>
            {index ? p.replace(/\\+$/, "").split("\\").pop() : p}
          </button>)}
        </nav>
        <label><SearchOutlined /><input type="search" aria-label="Фильтр на странице" placeholder="На странице · Ctrl F" ref={search}
          value={filter} onChange={e => { setFilter(e.target.value); select(); scroll.current?.scrollTo(0, 0); }} /></label>
      </div>
      <div className="fm-scroll" ref={scroll}>
        <table aria-label="Содержимое каталога">
          <thead><tr>{heading("name", "Имя")}{heading("bytes", "Размер")}<th aria-label="Действия" /></tr></thead>
          <tbody>{visible.map((item, index) => {
            const tooBig = !item.directory && item.size_bytes > MAX_FM_BYTES;
            const open = () => {
              if (disabled || tooBig) return;
              const target = fmJoin(path, item.name);
              if (item.directory) browse(target);
              else transfer("download", target);
            };
            return <tr key={item.name} aria-selected={selected === item.name} data-dir={item.directory}
              tabIndex={!disabled && (current ? current === item : !index) ? 0 : -1}
              onClick={() => { if (!disabled) select(item.name); }}
              onDoubleClick={() => { if (item.directory) open(); }}
              onKeyDown={e => {
                if (disabled || e.target !== e.currentTarget || e.altKey) return;
                if (e.key === "Enter") { e.preventDefault(); open(); return; }
                const row = e.currentTarget;
                const next = e.key === "ArrowUp" ? row.previousElementSibling : e.key === "ArrowDown" ? row.nextElementSibling :
                  e.key === "Home" ? row.parentElement?.firstElementChild : e.key === "End" ? row.parentElement?.lastElementChild : null;
                if (next instanceof HTMLTableRowElement) {
                  e.preventDefault(); next.focus(); select(visible[next.sectionRowIndex].name);
                }
              }}>
              <td title={item.name}>{item.directory ? <FolderFilled /> : <FileOutlined />}<span>{item.name}</span></td>
              <td title={item.directory ? undefined : item.size_bytes.toLocaleString("ru") + " байт"}>{item.directory ? "—" : size(item.size_bytes)}</td>
              <td><button disabled={disabled || tooBig} aria-label={item.directory ? "Открыть папку" : "Скачать"}
                title={tooBig ? "Файл больше 64 МиБ" : item.directory ? "Открыть папку" : "Скачать"} onClick={e => { e.stopPropagation(); open(); }}>
                {item.directory ? <ArrowRightOutlined /> : <DownloadOutlined />}
                <span className="fm-wide">{item.directory ? "Открыть" : "Скачать"}</span>
              </button></td>
            </tr>;
          })}</tbody>
        </table>
        {!visible.length && <p>{q ? "На этой странице нет совпадений" : "Папка пуста"}</p>}
      </div>
      <div className="fm-page">
        <span title={current?.name}>{current?.name || (q ? "Найдено на странице · " + visible.length : "Объектов на странице · " + entries.length)}</span>
        {(offset > 0 || more) && <>
          <button aria-label="Предыдущая страница" disabled={disabled || !offset} onClick={() => browse(path, Math.max(0, offset - 64))}><ArrowLeftOutlined /></button>
          {entries.length ? offset + 1 : 0}–{offset + entries.length}
          <button aria-label="Следующая страница" disabled={disabled || !more} onClick={() => browse(path, offset + 64)}><ArrowRightOutlined /></button>
        </>}
      </div>
    </>}
  </>;
}
