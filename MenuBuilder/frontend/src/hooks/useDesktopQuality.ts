import { onChange, onQuality } from "../utils/portalChanges";
import { useEffect, useState } from "react";
import { getDeviceStreamState, getRuntimeQuality, setRuntimeQuality } from "../api/video";
import type { JanusSnapshot } from "../api/janusClient";
import type { RuntimeQuality } from "../api/video";
import type { Observation, VideoReceiveMonitor } from "../utils/videoReceive";
import { DecoderQuality } from "../utils/decoderQuality";
import { DesktopQualityPolicy } from "../utils/desktopQuality";
import { MediaPath } from "../utils/mediaPath";

export interface DesktopQualitySession {
  device: number;
  lease: string;
  stream: string;
  channel: "desktop" | "camera";
  publisher: boolean;
  writerKey?: string;
}

// Reports can arrive every second. An acknowledged command needs its own immediate read.
export function qualityReadDue(age: number, hinted: boolean, afterCommand: boolean, misses = 0) {
  // A silent source gets probes after 15, 30 and then 60 s. Push and commands take priority.
  return afterCommand || age >= (hinted ? 5000 : misses < 2 ? 15000 : misses === 2 ? 30000 : 60000);
}

export function useDesktopQuality(session: DesktopQualitySession | null,
  monitor: VideoReceiveMonitor, singleViewer: () => Promise<boolean>, janusInfo: () => Promise<JanusSnapshot | undefined>) {
  const [quality, setQuality] = useState<RuntimeQuality | null>(null);
  const device = session?.device, lease = session?.lease, stream = session?.stream,
    publisher = session?.publisher, writerKey = session?.writerKey, channel = session?.channel;
  useEffect(() => {
    setQuality(null);
    if (device === undefined || !stream) return;
    const abort = new AbortController();
    const policy = new DesktopQualityPolicy();
    const path = new MediaPath();
    const decoder = new DecoderQuality();
    let busy = false;
    let qualitySupported = true;
    let writer = !!publisher && !!lease && !!writerKey;
    let cached: RuntimeQuality | undefined, readAt = 0, revision = 0, observed = -1;
    let readAfterCommand = false;
    let readRetryAt = 0;
    const off = onChange(device, ["quality"], () => { revision++; });
    let latest = 0, misses = 0;
    const unsubscribe = onQuality((id, epoch, at, value) => {
      if (!qualitySupported || id !== device || epoch !== stream || at <= latest) return;
      latest = at;
      misses = 0;
      // Push omits the native report. Capabilities are valid only within its acknowledged generation.
      cached = value.quality_revision && value.generation === cached?.generation
        ? { ...value, report: value.report ?? cached?.report } : value;
      observed = revision;
      readAt = performance.now();
      readRetryAt = 0;
      setQuality(value);
    });
    const tick = async (sample: Observation) => {
      if (busy || abort.signal.aborted) return;
      void path.relay.observe(sample, performance.now(), stream, abort.signal,
        () => getDeviceStreamState(device, channel, abort.signal), janusInfo);
      busy = true;
      try {
        const age = performance.now() - readAt;
        if (!qualitySupported || performance.now() < readRetryAt) {
          monitor.publish(path.measure({ available: false }, sample, performance.now()));
          return;
        }
        // Recheck a reduced stream promptly even if the notification channel went silent.
        if (!cached || qualityReadDue(age, observed !== revision || decoder.reduced, readAfterCommand, misses)) {
          const before = revision;
          readRetryAt = performance.now() + 5000;
          const start = latest;
          const snapshot = await getRuntimeQuality(device, stream, abort.signal);
          if (!abort.signal.aborted && start === latest) {
            misses = snapshot.available ? 0 : misses + 1;
            setQuality(snapshot);
            cached = snapshot;
            observed = before;
            readAt = performance.now();
          }
          readRetryAt = 0;
          readAfterCommand = false;
        }
        const current = cached;
        if (abort.signal.aborted || !current) return;
        const now = performance.now();
        const value = { ...current, report_age_ms: (current.report_age_ms ?? Infinity) + now - readAt };
        const profile = path.measure(value, sample, now);
        monitor.publish(profile);
        value.transport_available = profile.transport.available;
        if (writer && value.status !== "unconfirmed") {
          // A camera starts read-only. The original initiator explicitly grants
          // source adaptation using the same quality command and native target;
          // no new handshake or mutation is implied by START-only admission.
          if (value.quality_revision && profile.source.fresh && value.generation === 0
            && value.applied_kbps && value.status !== "pending" && value.status !== "unsupported") {
            readAfterCommand = true;
            await setRuntimeQuality(device, lease!, stream, value.requested_kbps ?? 0,
              writerKey!, abort.signal, undefined, value.quality_revision);
            return;
          }
          const network = policy.observeTarget(value, sample.visible ? sample.stats : null, now,
            decoder.reduced || profile.limit === "source" || (profile.scale ?? Infinity) <= 1, sample.visible ? sample.window : undefined);
          const target = network ?? (policy.pressure ? undefined
            : await decoder.decide(value, sample, now, singleViewer, profile));
          if (!target || !profile.source.fresh || abort.signal.aborted || cached !== current
            || value.report_age_ms + performance.now() - now >= 3000) return;
          readAfterCommand = true;
          await setRuntimeQuality(device, lease!, stream, target.kbps, writerKey!, abort.signal,
            target.rasterStep, value.quality_revision, target.scale);
          if (!abort.signal.aborted) {
            const reason = network ? policy.pressure ?? "recover"
              : decoder.reduced ? "recover" : profile.limit === "source" || profile.limit === "display" ? profile.limit : "decoder";
            path.lastRequest = { reason, kbps: target.kbps, step: target.rasterStep, at: now };
            if (!network) decoder.accepted(value, now);
          }
        }
      } catch (error) {
        const status = (error as { response?: { status?: number } })?.response?.status;
        // Lost authority cannot turn a viewing tab into a quality writer.
        if (status === 403 || status === 409) writer = false;
        if (status === 404) {
          // A legacy stream still has a receiver and may have relay diagnostics.
          qualitySupported = writer = false;
          if (!abort.signal.aborted) setQuality(null);
        }
      } finally {
        busy = false;
      }
    };
    const detach = monitor.subscribe(sample => void tick(sample));
    return () => { detach(); off(); unsubscribe(); abort.abort(); };
  }, [device, lease, stream, publisher, writerKey, channel, monitor, singleViewer, janusInfo]);
  return quality;
}
