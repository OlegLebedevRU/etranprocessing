import type { RuntimeQuality, StreamStateResponse } from "../api/video";
import type { JanusSnapshot } from "../api/janusClient";
import type { Observation } from "./videoReceive";

export type QualityRequest = {
  reason: "upstream" | "network" | "assembly" | "delay" | "decoder" | "display" | "source" | "recover";
  kbps: number; step?: number; at: number;
};

type Relay = {
  at: number; janus?: JanusSnapshot;
  ingress?: { state?: string; ageSeconds: number | null; packets: number };
};

// One initial snapshot and one per new incident, never a polling loop.
// The two observations need not have been taken at exactly the same instant.
export class RelayEvidence {
  private last?: Relay;
  private pending = false;
  private stalled = 0;
  private incident = false;

  async observe(sample: Observation, now: number, stream: string, signal: AbortSignal,
    ingress: () => Promise<StreamStateResponse>, janus: () => Promise<JanusSnapshot | undefined>) {
    const w = sample.window;
    if (signal.aborted || !sample.visible || !w) {
      this.stalled = 0;
      return;
    }
    this.stalled = !w.fps || w.display === 0 ? this.stalled + 1 : 0;
    const trouble = this.stalled >= 2 || !!w.freezes || w.congested;
    if (!trouble && !this.stalled) this.incident = false;
    if (this.pending || (this.last && (!trouble || this.incident || now - this.last.at < 30000))) return;
    this.pending = true;
    this.incident = trouble;
    try {
      const [state, info] = await Promise.allSettled([ingress(), janus()]);
      if (signal.aborted) return;
      const row = state.status === "fulfilled" && state.value.stream?.stream_instance_id === stream
        && state.value.stream.state === "running" ? state.value.ingress : undefined;
      this.last = { at: now, janus: info.status === "fulfilled" ? info.value : undefined,
        ingress: row ? { state: row.media_state, ageSeconds: row.idle_sec, packets: row.rtp_packets } : undefined };
    } finally { this.pending = false; }
  }

  snapshot(now: number) {
    if (!this.last) return;
    return { ...this.last, ageSeconds: Math.floor((now - this.last.at) / 1000) };
  }
}

// One instance per stream and receiver. Keep only the preceding counters.
export class MediaPath {
  lastRequest?: QualityRequest;
  readonly relay = new RelayEvidence();
  private previous?: { at: number; replaced: number; generation?: number; step?: number | null;
    rate?: number; busyMs: number };

  measure(q: RuntimeQuality, viewer: Observation, now: number) {
    const w = viewer.window;
    const age = q.report_age_ms ?? Infinity;
    const fresh = q.available && age >= 0 && age < 3000;
    const transport = fresh && q.transport_available && age + (q.transport_age_ms ?? 0) < 3000;
    const prev = this.previous;
    const at = now - age;
    const elapsed = prev ? at - prev.at : 0;
    const replaced = q.raw_replaced;
    // The portal projects counters every 5 s. Preserve the baseline across
    // stale ticks, without treating those ticks as new evidence or write permission.
    if (!viewer.visible || !w || !q.available || replaced === undefined || age >= 8000) this.previous = undefined;
    else if (fresh && (!prev || elapsed >= 500 || elapsed < -50 || prev.generation !== q.generation
      || prev.step !== q.raster_step || replaced < prev.replaced)) {
      const rate = prev && prev.generation === q.generation && prev.step === q.raster_step
        && elapsed >= 500 && elapsed <= 8000 && replaced >= prev.replaced
        ? (replaced - prev.replaced) * 1000 / elapsed : undefined;
      this.previous = { at, replaced, generation: q.generation, step: q.raster_step, rate,
        busyMs: rate !== undefined && rate >= 1.5 ? (prev?.busyMs ?? 0) + elapsed : 0 };
    }
    const replacements = fresh ? this.previous?.rate : undefined;

    const box = viewer.viewport;
    const width = q.coded_width ?? (q.raster_step === 0 ? q.initial_width : undefined);
    const height = q.coded_height ?? (q.raster_step === 0 ? q.initial_height : undefined);
    // Scale for object-fit: contain. Use measured viewport pixels, never change the input mapping.
    const scale = box && !box.native && width && height ? Math.min(box.width / width, box.height / height) : undefined;
    const pressure = transport ? q.transport_pressure : undefined;
    const limit = !viewer.visible ? "hidden" : pressure ? "upstream" : !w ? "unknown"
      : w.congested ? "network" : w.overloaded ? "decoder" : w.renderLimited ? "display"
      : (w.bufferMs ?? 0) >= 200 ? "buffer"
      : pressure === false && (replacements ?? 0) >= 1.5 && w.fps > 0 && w.fps < 5
        && (w.loss ?? 1) < 0.01 && (w.bufferMs ?? Infinity) < 150 && (w.decodeMs ?? Infinity) < 50
        && w.display !== undefined && w.display > 0 ? "source"
      : !fresh || pressure == null || !w.fps || !w.display || w.reason ? "unknown" : "clear";
    return {
      source: { width, height, replacements, busyMs: this.previous?.busyMs ?? 0, fresh, kbps: fresh ? q.applied_kbps : undefined },
      transport: { available: !!transport, pressure, kbps: transport ? q.delivery_kbps : undefined },
      viewer, scale, limit, lastRequest: this.lastRequest, relay: this.relay.snapshot(now),
    } as const;
  }
}

export type MediaPathProfile = ReturnType<MediaPath["measure"]>;
