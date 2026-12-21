import type { JanusStreamingClient, VideoReceiveStats } from "../api/janusClient";

export type Sample = VideoReceiveStats & { displayed?: number };
const delta = (a?: number, b?: number) =>
  a !== undefined && b !== undefined && a >= b ? a - b : undefined;
const mean = (seconds?: number, count?: number) => seconds !== undefined && count ? seconds * 1000 / count : undefined;

// All deltas belong to one inbound stream. Never attribute a stalled background timer to the decoder.
export function interval(a: Sample | null, b: Sample | null) {
  if (!a || !b || a.ssrc !== b.ssrc || a.id !== b.id) return;
  const seconds = (b.timestamp - a.timestamp) / 1000;
  if (!(seconds > 0 && seconds <= 3)) return;
  const decoded = delta(b.framesDecoded, a.framesDecoded);
  const frames = delta(b.framesReceived, a.framesReceived);
  const packets = delta(b.packetsReceived, a.packetsReceived);
  const lost = delta(b.packetsLost, a.packetsLost);
  if (decoded === undefined || b.framesReceived !== undefined && frames === undefined) return;
  const bytes = delta(b.bytesReceived, a.bytesReceived);
  const shown = delta(b.displayed, a.displayed);
  const dropped = delta(b.framesDropped, a.framesDropped);
  const freezes = delta(b.freezeCount, a.freezeCount);
  const decodeMs = mean(delta(b.totalDecodeTime, a.totalDecodeTime), decoded);
  const bufferMs = mean(delta(b.jitterBufferDelay, a.jitterBufferDelay),
    delta(b.jitterBufferEmittedCount, a.jitterBufferEmittedCount));
  const processingMs = mean(delta(b.totalProcessingDelay, a.totalProcessingDelay), decoded);
  const loss = packets && lost !== undefined ? lost / (packets + lost) : undefined;
  const fps = decoded / seconds;
  const input = (frames ?? 0) / seconds;
  const struggling = (dropped ?? 0) >= 2 || (freezes ?? 0) > 0 || fps < input * 0.8;
  const overloaded = input >= 5 && loss !== undefined && loss < 0.01 && struggling
    && decodeMs !== undefined && decodeMs * input >= 500;
  const reason = packets === 0 ? "Нет данных RTP" : loss !== undefined && loss >= 0.01 ? "Потери сети"
    : frames === 0 ? "Ожидание полного кадра" : overloaded ? "Перегрузка декодера"
    : !decoded ? "Ожидание декодирования" : shown === 0 ? "Нет показа" : undefined;
  return { fps, frames, dropped, freezes, decodeMs, bufferMs, processingMs, loss, overloaded, reason,
    display: shown === undefined ? undefined : shown / seconds,
    mbps: bytes === undefined ? undefined : bytes * 8 / seconds / 1e6 };
}

export type ReceiveWindow = ReturnType<typeof interval>;
export type Observation = { stats: Sample | null; window: ReceiveWindow; visible: boolean };
type Listener = (value: Observation) => void;

export class VideoReceiveMonitor {
  private listeners = new Set<Listener>();
  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  start(client: Pick<JanusStreamingClient, "getVideoReceiveStats">, video: HTMLVideoElement | null) {
    let previous: Sample | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const tick = async () => {
      const raw = await client.getVideoReceiveStats().catch(() => null);
      if (stopped) return;
      const playback = video?.getVideoPlaybackQuality?.();
      const stats = raw && { ...raw, displayed: playback && playback.totalVideoFrames - playback.droppedVideoFrames };
      const value = { stats, window: interval(previous, stats), visible: document.visibilityState === "visible" };
      previous = stats;
      timer = setTimeout(tick, 1000);
      for (const listener of this.listeners) listener(value);
    };
    void tick();
    return () => { stopped = true; clearTimeout(timer); };
  }
}
