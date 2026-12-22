import { useEffect, useState } from "react";
import type { RefObject } from "react";
import type { VideoReceiveMonitor } from "../../utils/videoReceive";
import type { RuntimeQuality } from "../../api/video";
import type { MediaPathProfile } from "../../utils/mediaPath";

const diagnosis: Record<MediaPathProfile["limit"], string> = {
  hidden: "Показ приостановлен", upstream: "Очередь на отправке", network: "Потери и задержка сети",
  decoder: "Перегрузка декодера", display: "Отстаёт показ", source: "Агент заменяет кадры",
  buffer: "Большая задержка в буфере браузера",
  clear: "Без признаков перегрузки", unknown: "Недостаточно данных",
};
const requests = { ...diagnosis, assembly: "Сборка кадра", delay: "Растёт задержка", recover: "Восстановление" };

interface Props {
  stream: string;
  profile?: string;
  codec?: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  monitor: VideoReceiveMonitor;
  quality?: RuntimeQuality | null;
  inline?: boolean;
}

/** Receiver observations only; no quality command, lease timer or HTTP polling. */
export function StreamQualityOverlay({ stream, profile, codec, videoRef, monitor, quality, inline = false }: Props) {
  const [text, setText] = useState("Измерение потока…");
  const [path, setPath] = useState<MediaPathProfile>();
  useEffect(() => {
    setPath(undefined);
    return monitor.onProfile(setPath);
  }, [stream, monitor]);
  useEffect(() => {
    setText("Измерение потока…");
    return monitor.subscribe(({ stats, window: w, presentation }) => {
      if (!w) {
        setText(stats ? "Измерение потока…" : "Метрики временно недоступны");
        return;
      }
      const video = videoRef.current;
      const size = video?.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : "Размер —";
      const format = (stats?.codec?.replace(/^video\//i, "") || codec || "Кодек —").toUpperCase();
      const policy = profile === "default" ? "HD" : profile === "low" ? "Medium" : "";
      const number = (x?: number, digits = 1) => x?.toFixed(digits) ?? "—";
      setText([
        [policy, format, size].filter(Boolean).join(" · "),
        "Приём " + number(w.mbps, 2) + " Мбит/с · потери " + number(w.loss === undefined ? undefined : w.loss * 100, 2) + "%",
        "Декод " + number(w.fps) + " · показ " + number(w.display) + " кадр/с",
        "Декод " + number(w.decodeMs) + " · буфер " + number(w.bufferMs) + " · обработка " + number(w.processingMs) + " мс",
        "Пропуски WebRTC " + number(w.dropped, 0) + " · плеер " + number(w.playbackDrops, 0) + " · замирания " + number(w.freezes, 0),
        presentation && "От приёма до планового показа " + number(presentation.playoutMs, 0)
          + " мс · опоздание вызова " + number(presentation.callbackLateMs, 0) + " мс",
        stats?.decoderImplementation, w.reason,
      ].filter(Boolean).join("\n"));
    });
  }, [stream, profile, codec, videoRef, monitor]);
  const box = path?.viewer.viewport;
  const command = path?.lastRequest;
  const relay = path?.relay;
  return <div data-testid="stream-quality-overlay" title="Цифровой профиль медиатракта. Прочерк означает отсутствие измерения"
    style={inline ? { whiteSpace: "pre-line", fontSize: 12, lineHeight: 1.6, fontVariantNumeric: "tabular-nums" } : { position: "absolute", top: 10, left: 10, zIndex: 5, pointerEvents: "none", whiteSpace: "pre-line", color: "#fff", background: "rgba(0,0,0,.65)", borderRadius: 5, padding: "5px 8px", fontSize: 11, lineHeight: 1.5, fontVariantNumeric: "tabular-nums" }}>{text}
    {quality?.available && `\nЦель ${quality.requested_kbps === 0 ? "Auto" : quality.requested_kbps ?? "—"} · кодировщик ${quality.applied_kbps ?? "—"} кбит/с${path?.source.fresh === false ? " · данные устарели" : ""}`}
    {path && `\nЗамены ${path.source.replacements?.toFixed(1) ?? "—"}/с · отправка ${path.transport.kbps ?? "—"} кбит/с\n${box ? "Окно " + box.width + "×" + box.height + " · " : ""}${diagnosis[path.limit]}`}
    {path && ` · RTT ${path.viewer.stats?.rttMs?.toFixed(0) ?? "—"} мс`}
    {relay && `\nСнимок ${relay.ageSeconds} с назад · ingress ${relay.ingress?.state ?? "—"} · RTP ${relay.ingress?.packets ?? "—"}\nJanus · зрителей ${relay.janus?.viewers ?? "—"} · возраст видео ${relay.janus?.videoAgeMs ?? "—"} мс`}
    {command && `\nЗапрос · ${requests[command.reason]} → ${command.kbps} кбит/с${command.step == null ? "" : " · шаг " + command.step}`}</div>;
}
