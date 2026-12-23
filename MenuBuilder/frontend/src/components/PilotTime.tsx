import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Tooltip } from "antd";
import { ClockCircleOutlined } from "@ant-design/icons";
import client from "../api/client";
import { hasPcSessions, stopPcSessions, watchPcSessions } from "../utils/pcSessions";
import "./pilot-time.css";

type Allowance = { remaining: number; active: number; day_ends_in: number; period: string };
const path = "/v1/subscriptions/time";
const graceMs = 120_000;

export function PilotTime() {
  const [time, setTime] = useState<(Allowance & { sampled: number })>();
  const [overlay, setOverlay] = useState<Element>(() => document.fullscreenElement ?? document.body);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const move = () => setOverlay(document.fullscreenElement ?? document.body);
    document.addEventListener("fullscreenchange", move);
    return () => document.removeEventListener("fullscreenchange", move);
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [grace, setGrace] = useState(0);
  const request = useRef<(extend?: string) => void>(() => {});

  useEffect(() => {
    let readTimer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    let deadline = 0;
    let period = "";
    let extending = false;
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("l4desk-time") : null;
    const schedule = (ms: number) => {
      clearTimeout(readTimer);
      readTimer = setTimeout(() => void read(), ms);
    };
    async function read(extend?: string) {
      if (extending) return;
      clearTimeout(readTimer);
      controller?.abort();
      controller = new AbortController();
      const options = { signal: controller.signal, timeout: 8000 };
      extending = !!extend;
      if (extend) setBusy(true);
      try {
        const { data } = extend
          ? await client.post<Allowance>(path + "/extend", { period: extend }, options)
          : await client.get<Allowance>(path, options);
        if (options.signal.aborted) return;
        const sampled = Date.now();
        setTime({ ...data, sampled });
        setNow(sampled);
        setError(false);
        if (extend && data.remaining) channel?.postMessage("refresh");
        const local = hasPcSessions();
        if (data.remaining || !local || period !== data.period) deadline = 0;
        period = data.period;
        let next = data.day_ends_in * 1000;
        if (local && !data.remaining) {
          deadline ||= Date.now() + graceMs;
          if (Date.now() >= deadline) {
            // Rechecked on the server in case another browser has already extended.
            stopPcSessions();
            next = Math.min(next, 15_000);
          } else next = Math.min(next, deadline - Date.now());
        } else if (data.remaining && (data.active || local)) {
          next = Math.min(next, 300_000, data.remaining * 1000 / Math.max(data.active, 1));
        }
        setGrace(local && !data.remaining ? deadline : 0);
        schedule(Math.max(1000, next));
      } catch {
        if (options.signal.aborted) return;
        setError(true);
        schedule(60_000);
      } finally {
        if (!options.signal.aborted) {
          extending = false;
          setBusy(false);
        }
      }
    }
    request.current = read;
    const refresh = () => schedule(500);
    const off = watchPcSessions(refresh);
    if (channel) channel.onmessage = refresh;
    void read();
    return () => {
      off();
      channel?.close();
      controller?.abort();
      clearTimeout(readTimer);
    };
  }, []);

  useEffect(() => {
    if (!grace && (!time?.active || !time.remaining)) return;
    const timer = setInterval(() => setNow(Date.now()), grace ? 1000 : 10_000);
    return () => clearInterval(timer);
  }, [grace, time]);

  if (!time) return error ? <Button size="small" onClick={() => request.current()}>Проверить время</Button> : null;
  const seconds = Math.max(0, Math.ceil((grace - now) / 1000));
  const remaining = Math.max(1, time.remaining - Math.max(0, now - time.sampled) / 1000 * time.active);
  return time.remaining ? (
    <Tooltip title="30 минут на экраны ПК, консоль и файлы вместе. Параллельные сеансы расходуют время отдельно. Обновление в 00:00 МСК. В пилоте продление бесплатно.">
      <span className="pc-time" tabIndex={0}><ClockCircleOutlined />{Math.ceil(remaining / 60)} мин</span>
    </Tooltip>
  ) : createPortal(
    <aside className="pc-renew" aria-label="Бесплатное время">
      <div>
        <strong>30 минут использованы</strong>
        <div>Ещё 30 минут бесплатно · без списаний</div>
        {seconds > 0 && <div>До остановки сеансов ПК {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</div>}
        {error && <span role="alert">Не удалось проверить время. Повторите попытку.</span>}
      </div>
      <Button type="primary" loading={busy} onClick={() => request.current(time.period)}>Продлить</Button>
    </aside>, overlay
  );
}
