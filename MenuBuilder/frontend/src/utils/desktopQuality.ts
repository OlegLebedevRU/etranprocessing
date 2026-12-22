import type { CameraScale, RuntimeQuality } from "../api/video";
import type { VideoReceiveStats } from "../api/janusClient";
import type { Observation } from "./videoReceive";

export interface DesktopQualityTarget { kbps: number; rasterStep?: number; scale?: CameraScale }

/** Only the publisher runs this policy. Transport reports never issue commands.
 * Sender queues take priority. Isolated receiver delay may be a slow IDR.
 */
export class DesktopQualityPolicy {
  private previous: VideoReceiveStats | null = null;
  private clearSince: number | null = null;
  private lastChange = -Infinity;
  private receiverDelayMs = 0;
  private appliedKbps: number | null = null;
  private appliedStep: number | null = null;
  private raisedStep: number | null = null;
  private rasterRetryMs = 5000;
  private rasterFailedAt = -Infinity;
  private incompleteSince: number | null = null;
  private impaired = 0;
  private lastSoftCut = -Infinity;
  pressure?: "upstream" | "network" | "assembly" | "delay";

  observe(quality: RuntimeQuality, stats: VideoReceiveStats | null, now: number): number | null {
    return this.observeTarget(quality, stats, now)?.kbps ?? null;
  }

  observeTarget(quality: RuntimeQuality, stats: VideoReceiveStats | null, now: number, holdRecovery = false,
    window?: Observation["window"]): DesktopQualityTarget | null {
    const previous = stats && this.previous && stats.id === this.previous.id && stats.ssrc === this.previous.ssrc
      && stats.timestamp > this.previous.timestamp && stats.timestamp - this.previous.timestamp <= 3000
      ? this.previous : null;
    this.previous = stats;
    this.pressure = undefined;
    const priorDelay = this.receiverDelayMs;
    if (!previous) this.clearSince = null;
    const local = window?.overloaded || window?.renderLimited;
    // Compare actual track delivery with the 90 kHz source clock. Video element
    // mediaTime can be rebased by Chrome and conceal seconds of queued video.
    // This measures accumulated delay, independently of packet loss or drops.
    if (!stats || !previous || local) this.receiverDelayMs = 0;
    else if (stats.sourceTimestamp !== undefined && previous.sourceTimestamp !== undefined
      && stats.sourceRtpTimestamp !== undefined && previous.sourceRtpTimestamp !== undefined) {
      const elapsed = stats.sourceTimestamp - previous.sourceTimestamp;
      const media = ((stats.sourceRtpTimestamp - previous.sourceRtpTimestamp) | 0) / 90;
      if (elapsed < 0 || media < 0) this.receiverDelayMs = 0;
      else if (elapsed > 0 && media > 0) this.receiverDelayMs = Math.max(0, this.receiverDelayMs + elapsed - media);
    } else this.receiverDelayMs = 0;
    const received = stats && previous && stats.packetsReceived !== undefined && previous.packetsReceived !== undefined
      ? stats.packetsReceived - previous.packetsReceived : 0;
    const validNetwork = !!stats && !!previous && stats.timestamp > previous.timestamp && received >= 0
      && stats.packetsReceived !== undefined && previous.packetsReceived !== undefined
      && stats.packetsLost !== undefined && previous.packetsLost !== undefined;
    // framesReceived counts complete assembled frames before decoding (W3C).
    // Continued RTP arrival without a complete frame can expose a large IDR
    // before the first decode. Missing data, idle sources, new loss and decoder
    // stalls alone do not establish this assembly-delay measurement.
    if (!stats || !previous) {
      this.incompleteSince = stats?.framesReceived === 0 && (stats.packetsReceived ?? 0) > 0 ? now : null;
    } else if (validNetwork && received > 0 && stats.framesReceived !== undefined
      && stats.framesReceived === previous.framesReceived && stats.packetsLost! <= previous.packetsLost!) {
      this.incompleteSince ??= now;
    } else this.incompleteSince = null;
    const stale = (quality.report_age_ms ?? Infinity) >= 3000;
    if (!quality.available || (quality.report_age_ms ?? Infinity) >= 8000
      || quality.status === "unsupported" || quality.status === "pending"
      || !quality.applied_kbps || !quality.ceiling_kbps) {
      this.clearSince = null;
      this.impaired = 0;
      return null;
    }
    const step = quality.raster_available ? quality.raster_step ?? 0 : 0;
    if (this.appliedKbps !== quality.applied_kbps || this.appliedStep !== step) {
      // Assess new queue growth after an acknowledged actuator change. A
      // receiver can retain a fixed playout offset after its queue has drained;
      // repeatedly cutting for that old offset would pin quality at the floor.
      this.receiverDelayMs = 0;
      this.appliedKbps = quality.applied_kbps;
      this.appliedStep = step;
      this.clearSince = null;
      this.impaired = 0;
      if (previous) this.incompleteSince = null;
    }
    // Loss alone is ambiguous. Require two impaired intervals, with playout
    // delay or freezes, before cutting for the last hop to the viewer.
    this.impaired = previous && window?.congested ? this.impaired + 1 : 0;
    const upstream = !stale && quality.transport_available && quality.transport_pressure === true;
    // With full viewer telemetry, a delayed source frame must still be falling
    // behind in the next interval. A fixed offset is not a growing queue.
    const delay = this.receiverDelayMs > 200 &&
      (!window || (priorDelay > 200 && this.receiverDelayMs > priorDelay));
    const pressure = this.pressure = upstream ? "upstream"
      : this.incompleteSince !== null && now - this.incompleteSince > 200 ? "assembly"
      : this.impaired >= 2 ? "network" : delay ? "delay" : undefined;
    const hold = local || window?.congested || window?.display === 0;
    if (pressure || hold) this.clearSince = null;
    if (stale) {
      if (!validNetwork || !received || !previous || !stats || stats.framesDecoded <= previous.framesDecoded)
        this.clearSince = null;
      return null;
    }
    if (now - this.lastChange < 1000) return null;
    const current = quality.applied_kbps, ceiling = quality.ceiling_kbps;
    const floor = quality.bitrate_min_kbps === undefined ? 100 : Math.max(1, quality.bitrate_min_kbps);
    let target: number | null = null;
    let targetStep = step;
    if (pressure) {
      if (this.raisedStep !== null && step <= this.raisedStep) {
        this.rasterFailedAt = now;
        // Operator-approved compromise: repeated failures reduce probe frequency,
        // but never impose minutes of extra cooldown after the link recovers.
        this.rasterRetryMs = Math.min(30000, this.rasterRetryMs * 2);
        this.raisedStep = null;
      }
      const mild = pressure === "network" || (pressure === "delay" && !!window);
      if (mild && now - this.lastSoftCut < 5000) return null;
      target = Math.max(floor, Math.floor(current * (mild ? 0.75 : 0.5)));
      // A camera may acknowledge configuration while its encoder clamps the
      // actual target. Do not resend the same ineffective reduction forever;
      // upward recovery remains available once pressure clears.
      if (quality.quality_revision && target === quality.requested_kbps && target !== current) return null;
      if (mild) this.lastSoftCut = now;
      // One half-size raster has one quarter of the pixels. A known large IDR
      // needs that reduction immediately: lowering mean bitrate cannot remove
      // a keyframe already queued on the link. Use the same 200 ms queue budget,
      // not a second arbitrary threshold or a hardware-specific alignment.
      const oversizedIdr = (quality.last_idr_bytes ?? 0) * 8 > target * 200;
      if (!mild && quality.raster_available && quality.initial_width && quality.initial_height
        && (oversizedIdr || target <= ceiling / 4 ** (step + 1)) && ceiling / 4 ** (step + 1) >= floor
        && quality.initial_width >= 640 * 2 ** (step + 1)
        && quality.initial_height >= 360 * 2 ** (step + 1)) targetStep++;
      if (target === current) this.receiverDelayMs = 0; // No actuator headroom: avoid retaining an old offset forever.
    } else if (!hold && quality.transport_available && validNetwork && received > 0
      && previous && stats && stats.framesDecoded > previous.framesDecoded) {
      this.clearSince ??= now;
      if (now - this.clearSince >= 5000) {
        // Restore the rate budget for the NEXT larger raster before probing it.
        // Four times as many pixels at the old quarter-rate budget can starve
        // an encoder and produce a large IDR even after the network recovers.
        const nextRasterBudget = Math.max(floor, Math.floor(ceiling / 4 ** Math.max(0, step - 1)));
        if (step > 0 && current >= nextRasterBudget) {
          if (!holdRecovery && now - this.rasterFailedAt >= this.rasterRetryMs) {
            target = current; targetStep--;
            this.raisedStep = targetStep;
          }
        } else {
          // A busy HEVC desktop at native size benefits from restoring detail
          // faster. Static content and unknown codecs keep the usual ramp.
          const busyHevc = !quality.quality_revision && step === 0 && /^video\/h265$/i.test(stats.codec ?? "")
            && (window?.mbps ?? 0) * 1000 >= current * 0.8 && (window?.loss ?? 1) < 0.01;
          target = Math.min(nextRasterBudget, current + Math.max(1, Math.floor(ceiling * (busyHevc ? 0.2 : 0.1))));
        }
        this.clearSince = now;
      }
    } else this.clearSince = null;
    if (target === null || (target === current && targetStep === step)) return null;
    this.lastChange = now;
    return { kbps: target, ...(targetStep === step ? {} : { rasterStep: targetStep }) };
  }
}
