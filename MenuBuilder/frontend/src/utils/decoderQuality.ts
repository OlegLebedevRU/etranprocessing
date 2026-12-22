import type { RuntimeQuality } from "../api/video";
import type { DesktopQualityTarget } from "./desktopQuality";
import type { Observation } from "./videoReceive";
import type { MediaPathProfile } from "./mediaPath";

type Adjustment = { lower: DesktopQualityTarget; restore: DesktopQualityTarget };

function adjustment(q: RuntimeQuality): Adjustment | undefined {
  const kbps = q.applied_kbps;
  if (!kbps || !q.ceiling_kbps) return;
  if (!q.quality_revision) {
    // Desktop v2 can resize at runtime. Never guess a frame-rate command for older agents.
    if (!q.raster_available || q.raster_step !== 0 || !q.initial_width || !q.initial_height
      || q.initial_width < 1280 || q.initial_height < 720 || q.ceiling_kbps / 4 < (q.bitrate_min_kbps ?? 100)) return;
    return { lower: { kbps, rasterStep: 1 }, restore: { kbps, rasterStep: 0 } };
  }
  const actual = q.report?.actual, supported = q.report?.supported_targets;
  if (q.persistence !== "volatile" || !actual?.configured || !supported) return;
  const { coded_width: w, coded_height: h, nominal_fps: fps, configured } = actual;
  if (supported.includes("size") && w && h && w >= 1280 && h >= 720
    && configured.size !== undefined && w % 4 === 0 && h % 4 === 0) {
    return { lower: { kbps, scale: { size: (w / 2) + "x" + (h / 2) } },
      restore: { kbps, scale: { size: configured.size } } };
  }
  if (supported.includes("target_fps") && fps && fps >= 15 && Number.isInteger(configured.target_fps)) {
    return { lower: { kbps, scale: { target_fps: Math.max(10, Math.floor(fps / 2)) } },
      restore: { kbps, scale: { target_fps: configured.target_fps! } } };
  }
}

// At most one reversible change. Keep decoder pressure separate from congestion control.
export class DecoderQuality {
  private observedAt = -Infinity;
  private bad = 0;
  private slow = 0;
  private lastLimit?: MediaPathProfile["limit"];
  private clear = 0;
  private retryAt = 0;
  private checkAt = 0;
  private active?: Adjustment;

  get reduced() { return !!this.active; }

  async decide(q: RuntimeQuality, sample: Observation, now: number,
    exclusive: () => Promise<boolean>, profile?: MediaPathProfile): Promise<DesktopQualityTarget | undefined> {
    if (now - this.observedAt > 2500) this.bad = this.clear = this.slow = 0;
    this.observedAt = now;
    const w = sample.window;
    const limit = profile?.limit ?? (w?.overloaded ? "decoder" : w?.renderLimited ? "display" : "unknown");
    const source = limit === "source";
    this.slow = sample.visible && w && w.fps > 0 && w.fps < 5 && (w.loss ?? 1) < 0.01
      && !w.renderLimited && !w.overloaded ? this.slow + 1 : 0;
    const healthy = sample.visible && w && w.fps > 0 && !w.overloaded && !w.renderLimited && !w.freezes && !w.dropped
      && !source && w.display !== 0 && (w.bufferMs ?? 0) < 150
      && w.loss !== undefined && w.loss < 0.01 && w.decodeMs !== undefined && w.decodeMs * w.fps < 350;
    if (limit !== this.lastLimit) this.bad = 0;
    this.lastLimit = limit;
    this.bad = sample.visible && (source || limit === "decoder" || limit === "display") ? this.bad + 1 : 0;
    this.clear = healthy ? this.clear + 1 : 0;
    if ((q.report_age_ms ?? Infinity) >= 3000) return;
    if (!q.available || !q.applied_kbps || !q.transport_available
      || q.transport_pressure || (q.status !== "nominal" && q.status !== "limited")) {
      this.bad = this.clear = 0;
      return;
    }
    if (!sample.visible) return;
    if (this.active) {
      if (q.raster_step != null && q.raster_step > 1) {
        this.active = undefined; // Network policy now owns the smaller raster.
        return;
      }
      const needsDetail = this.clear >= 15 && (profile?.scale ?? Infinity) > 1;
      if (now < this.checkAt && !needsDetail) return;
      this.checkAt = now + 5000;
      if (!needsDetail && await exclusive()) return;
      if (!this.active.restore.scale && q.applied_kbps < (q.ceiling_kbps ?? Infinity)) return;
      return { ...this.active.restore, kbps: q.applied_kbps };
    }
    // Let software capture shed work first. Do not sacrifice a small desktop
    // or text at native zoom solely because the source is slow.
    if (source && ((q.initial_width ?? 0) < 1920 || (q.initial_height ?? 0) < 1080
      || (profile?.scale ?? Infinity) > 0.5)) return;
    if (now < this.retryAt || (source ? this.slow < 3 || (profile?.source.busyMs ?? 0) < 6000 : this.bad < 3)) return;
    const change = adjustment(q);
    if (!change) return;
    this.retryAt = now + 15000;
    if (await exclusive()) return change.lower;
  }

  accepted(q: RuntimeQuality, now: number) {
    this.active = this.active ? undefined : adjustment(q);
    this.clear = this.bad = 0;
    this.checkAt = now + 5000;
    this.retryAt = now + 30000;
  }
}
