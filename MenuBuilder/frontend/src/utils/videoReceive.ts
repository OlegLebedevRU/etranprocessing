import type { JanusStreamingClient, VideoReceiveStats } from "../api/janusClient";
import type { MediaPathProfile } from "./mediaPath";

export type Sample = VideoReceiveStats & { displayed?: number; playbackDrops?: number };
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
  const playbackDrops = delta(b.playbackDrops, a.playbackDrops);
  const shown = b.playbackDrops !== undefined && playbackDrops === undefined
    ? undefined : delta(b.displayed, a.displayed);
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
  // Decoding may keep up while the compositor discards frames. Allow a frame
  // either side of the sampling boundary and never count a paused element.
  const renderLimited = !overloaded && fps >= 5 && shown !== undefined && decoded - shown >= 2
    && (shown < decoded * 0.7 || (playbackDrops ?? 0) >= Math.max(2, decoded * 0.15))
    && loss !== undefined && loss < 0.01;
  const congested = loss !== undefined && loss >= 0.02
    && ((bufferMs ?? 0) >= 150 || (freezes ?? 0) > 0);
  const reason = packets === 0 ? "Нет данных RTP" : loss !== undefined && loss >= 0.01 ? "Потери сети"
    : frames === 0 ? "Ожидание полного кадра" : overloaded ? "Перегрузка декодера"
    : !decoded ? "Ожидание декодирования" : renderLimited ? "Перегрузка показа" : shown === 0 ? "Нет показа" : undefined;
  return { fps, frames, dropped, playbackDrops, freezes, decodeMs, bufferMs, processingMs, loss, overloaded, renderLimited, congested, reason,
    display: shown === undefined ? undefined : shown / seconds,
    mbps: bytes === undefined ? undefined : bytes * 8 / seconds / 1e6 };
}

export type ReceiveWindow = ReturnType<typeof interval>;
export type Observation = { stats: Sample | null; window: ReceiveWindow; visible: boolean;
  presentation?: { count: number; playoutMs: number; callbackLateMs: number };
  viewport?: { width: number; height: number; native?: boolean } };
type Listener = (value: Observation) => void;

export class VideoReceiveMonitor {
  private count = 0;
  private playout = 0;
  private late = 0;

  // Reuse the freshness callback. Both timestamps use the browser's clock.
  observeFrame(now: number, frame: VideoFrameCallbackMetadata & { receiveTime?: number }) {
    const received = frame.receiveTime, expected = frame.expectedDisplayTime;
    if (received === undefined || !Number.isFinite(expected - received) || received > expected) return;
    this.count++;
    this.playout += expected - received;
    this.late += Math.max(0, now - expected);
  }

  private profiles = new Set<(profile: MediaPathProfile) => void>();
  onProfile(listener: (profile: MediaPathProfile) => void) {
    this.profiles.add(listener);
    return () => { this.profiles.delete(listener); };
  }
  publish(profile: MediaPathProfile) {
    for (const listener of this.profiles) listener(profile);
  }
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
      const pip = !!video && document.pictureInPictureElement === video;
      const box = video && !pip && !video.paused && document.visibilityState === "visible"
        ? video.getBoundingClientRect() : undefined;
      const visible = (pip || document.visibilityState === "visible") && !video?.paused
        && (!box || (box.width > 0 && box.height > 0));
      const viewport = visible && box ? {
        width: Math.round(box.width * devicePixelRatio), height: Math.round(box.height * devicePixelRatio),
        native: video?.dataset.nativeSize === "true",
      } : undefined;
      const playback = visible && video?.getVideoPlaybackQuality?.();
      const stats = raw && { ...raw, displayed: playback ? playback.totalVideoFrames - playback.droppedVideoFrames : undefined,
        playbackDrops: playback ? playback.droppedVideoFrames : undefined };
      const window = visible ? interval(previous, stats) : undefined;
      const presentation = window && this.count ? { count: this.count,
        playoutMs: this.playout / this.count, callbackLateMs: this.late / this.count } : undefined;
      this.count = this.playout = this.late = 0;
      const value = { stats, window, presentation, visible, viewport };
      previous = visible ? stats : null;
      timer = setTimeout(tick, 1000);
      for (const listener of this.listeners) listener(value);
    };
    void tick();
    return () => { stopped = true; clearTimeout(timer); };
  }
}
