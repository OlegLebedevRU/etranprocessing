import type { RuntimeQuality } from "../api/video";
import type { DesktopQualityTarget } from "./desktopQuality";
import type { Observation } from "./videoReceive";

type Adjustment = { lower: DesktopQualityTarget; restore: DesktopQualityTarget };

function adjustment(q: RuntimeQuality): Adjustment | undefined {
  const kbps = q.applied_kbps;
  if (!kbps || !q.ceiling_kbps) return;
  if (!q.quality_revision) {
    // Desktop v2 can resize at runtime. Never guess a frame-rate command for older agents.
    if (kbps < q.ceiling_kbps || !q.raster_available || q.raster_step !== 0 || !q.initial_width || !q.initial_height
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
  private clear = 0;
  private retryAt = 0;
  private checkAt = 0;
  private active?: Adjustment;

  get reduced() { return !!this.active; }

  async decide(q: RuntimeQuality, sample: Observation, now: number,
    exclusive: () => Promise<boolean>): Promise<DesktopQualityTarget | undefined> {
    if (now - this.observedAt > 2500) this.bad = this.clear = 0;
    this.observedAt = now;
    const w = sample.window;
    const healthy = sample.visible && w && w.fps > 0 && !w.overloaded && !w.freezes && !w.dropped
      && w.loss !== undefined && w.loss < 0.01 && w.decodeMs !== undefined && w.decodeMs * w.fps < 350;
    this.bad = sample.visible && w?.overloaded ? this.bad + 1 : 0;
    this.clear = healthy ? this.clear + 1 : 0;
    if (!q.available || !q.applied_kbps || !q.transport_available || (q.report_age_ms ?? Infinity) >= 3000
      || q.transport_pressure || (q.status !== "nominal" && q.status !== "limited")) {
      this.bad = this.clear = 0;
      return;
    }
    if (this.active) {
      if (q.raster_step != null && q.raster_step > 1) {
        this.active = undefined; // Network policy now owns the smaller raster.
        return;
      }
      if (now < this.checkAt && this.clear < 15) return;
      this.checkAt = now + 5000;
      if (this.clear < 15 && sample.visible && await exclusive()) return;
      if (!this.active.restore.scale && q.applied_kbps < (q.ceiling_kbps ?? Infinity)) return;
      return { ...this.active.restore, kbps: q.applied_kbps };
    }
    if (now < this.retryAt || this.bad < 3) return;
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
