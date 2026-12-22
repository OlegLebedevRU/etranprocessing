import { expect, it, vi } from "vitest";
import { MediaPath, RelayEvidence } from "../utils/mediaPath";
import { DesktopQualityPolicy } from "../utils/desktopQuality";
import { DecoderQuality } from "../utils/decoderQuality";
import { interval } from "../utils/videoReceive";
import type { RuntimeQuality } from "../api/video";

const q: RuntimeQuality = { available: true, transport_available: true, transport_pressure: false,
  raster_available: true, raster_step: 0, initial_width: 1920, initial_height: 1080,
  status: "nominal", report_age_ms: 0, applied_kbps: 2000, ceiling_kbps: 2000, raw_replaced: 0 };
const frame = (n: number, fps = 10, shown = fps, lost = 0) => ({
  timestamp: n * 1000, packetsReceived: 100 * n, packetsLost: lost * n, framesDecoded: fps * n,
  framesReceived: fps * n, displayed: shown * n, totalDecodeTime: 0.002 * fps * n,
  jitterBufferEmittedCount: fps * n, jitterBufferDelay: (lost ? 0.2 : 0.02) * fps * n,
  bytesReceived: n * 120000, codec: "video/H265",
});
it("reads ingress and Janus on entry and isolated incidents without polling healthy or stuck streams", async () => {
  const d = new RelayEvidence(), stop = new AbortController();
  const read = vi.fn(async () => ({ sn: "test", stream: { state: "running", stream_instance_id: "one" },
    ingress: { sn: "test", streaming: true, media_state: "live" as const, idle_sec: 0, bytes: 42, rtp_packets: 13 } }));
  const janus = vi.fn(async () => ({ viewers: 1 }));
  for (let i = 0; i < 180; i++) {
    const s = sample(i, i >= 45 && i < 120 || i >= 150 ? 0 : 10);
    await d.observe(s, i * 1000, "one", stop.signal, read, janus);
  }
  expect(read).toHaveBeenCalledTimes(3);
  expect(janus).toHaveBeenCalledTimes(3);
  expect(d.snapshot(180000)).toMatchObject({ ingress: { packets: 13 }, janus: { viewers: 1 }, ageSeconds: 29 });
});
it("isolates old epochs, missing diagnostics, hidden tabs and abandoned requests", async () => {
  const d = new RelayEvidence(), stop = new AbortController();
  const read = vi.fn(async () => ({ sn: "test", stream: { state: "running", stream_instance_id: "other" },
    ingress: { sn: "test", streaming: true, idle_sec: 0, bytes: 42, rtp_packets: 13 } }));
  const janus = vi.fn(async () => { throw Error("not available"); });
  await d.observe({ ...sample(1), visible: false }, 0, "one", stop.signal, read, janus);
  expect(read).not.toHaveBeenCalled();
  await d.observe(sample(2), 1000, "one", stop.signal, read, janus);
  expect(d.snapshot(1000)).toEqual({ ingress: undefined, janus: undefined, at: 1000, ageSeconds: 0 });
  const late = new RelayEvidence();
  const pending = late.observe(sample(3), 2000, "one", stop.signal, read, janus);
  stop.abort();
  await pending;
  expect(late.snapshot(3000)).toBeUndefined();
});
function sample(n: number, fps = 10, shown = fps, lost = 0) {
  const stats = frame(n, fps, shown, lost);
  return { stats, visible: true, viewport: { width: 960, height: 600 },
    window: interval(frame(n - 1, fps, shown, lost), stats) };
}
it("attributes compositor loss without blaming the network and freezes upward probes", async () => {
  const p = new MediaPath(), net = new DesktopQualityPolicy(), d = new DecoderQuality();
  const reduced = { ...q, applied_kbps: 1000 };
  for (let i = 1; i <= 8; i++) {
    const s = sample(i, 10, 4), now = i * 1000;
    const m = p.measure(reduced, s, now);
    expect(m.limit).toBe("display");
    expect(net.observeTarget(reduced, s.stats, now, false, s.window)).toBeNull();
    if (i <= 3) expect(await d.decide(reduced, s, now, async () => true, m))
      .toEqual(i === 3 ? { kbps: 1000, rasterStep: 1 } : undefined);
  }
});
it("reports residual playout delay without assuming ongoing loss or lowering quality", () => {
  const p = new MediaPath(), net = new DesktopQualityPolicy();
  for (let i = 1; i <= 8; i++) {
    const s = sample(i);
    const window = { ...s.window!, bufferMs: i < 8 ? 350 : 30 };
    expect(p.measure(q, { ...s, window }, i * 1000).limit).toBe(i < 8 ? "buffer" : "clear");
    expect(net.observeTarget(q, s.stats, i * 1000, false, window)).toBeNull();
    expect(net.pressure).toBeUndefined();
  }
});
it("requires sustained viewer loss with delay and cuts rate before sacrificing pixels", () => {
  const net = new DesktopQualityPolicy();
  for (let i = 1; i <= 3; i++) {
    const s = sample(i, 10, 10, 4);
    expect(net.observeTarget({ ...q, last_idr_bytes: 500000 }, s.stats, i * 1000, false, s.window))
      .toEqual(i === 3 ? { kbps: 1500 } : null);
  }
});
it("ignores an isolated late IDR, detects growing delay and bounds receiver cuts", () => {
  const net = new DesktopQualityPolicy();
  for (const [i, lag] of [0, 420, 420, 0, 260, 460, 680, 800].entries()) {
    const s = sample(i);
    const stats = { ...s.stats, sourceTimestamp: i * 1000, sourceRtpTimestamp: (i * 1000 - lag) * 90 };
    expect(net.observeTarget(q, stats, i * 1000, false, s.window)).toEqual(i === 5 ? { kbps: 1500 } : null);
    if (i === 5) expect(net.pressure).toBe("delay");
  }
});
it("backs off for a slow source only after six intervals and only when detail still fits", async () => {
  for (const width of [960, 1920]) {
    const p = new MediaPath(), d = new DecoderQuality(), alone = vi.fn(async () => true);
    for (let i = 0; i <= 6; i++) {
      const s = { ...sample(i, 3), viewport: { width, height: 1080 } }, now = i * 1000;
      const v = { ...q, raw_replaced: 2 * i }, m = p.measure(v, s, now);
      expect(m.limit).toBe(i ? "source" : "clear");
      expect(await d.decide(v, s, now, alone, m))
        .toEqual(i === 6 && width === 960 ? { kbps: 2000, rasterStep: 1 } : undefined);
    }
    expect(alone).toHaveBeenCalledTimes(width === 960 ? 1 : 0);
  }
});
it("expires upstream feedback and rejects counter resets, inactive and repeated samples", () => {
  const p = new MediaPath();
  p.measure(q, sample(0), 0);
  expect(p.measure({ ...q, raw_replaced: 3, transport_age_ms: 3001 }, sample(1, 3), 1000).limit).toBe("unknown");
  const cached = p.measure({ ...q, raw_replaced: 3, report_age_ms: 1000 }, sample(2), 2000);
  expect(cached.source).toMatchObject({ replacements: 3, busyMs: 1000 });
  expect(p.measure(q, sample(3), 3000).source.replacements).toBeUndefined();
  expect(p.measure(q, { ...sample(4), visible: false }, 4000).limit).toBe("hidden");
  expect(p.measure({ ...q, raw_replaced: 22 }, sample(5), 5000).source.replacements).toBeUndefined();
});
it("bridges five-second pushes without issuing commands on an expired report", async () => {
  const p = new MediaPath(), d = new DecoderQuality(), net = new DesktopQualityPolicy();
  for (let i = 0; i <= 10; ++i) {
    const now = i * 1000, age = i % 5 * 1000, s = sample(i, 3);
    const v = { ...q, report_age_ms: age, raw_replaced: (i - i % 5) * 2 };
    const m = p.measure(v, s, now);
    expect(await d.decide(v, s, now, async () => true, m))
      .toEqual(i === 10 ? { kbps: 2000, rasterStep: 1 } : undefined);
    if (i === 10) expect(m.source).toMatchObject({ replacements: 2, busyMs: 10000 });
    const target = net.observeTarget({ ...v, applied_kbps: 1000, transport_available: m.transport.available },
      s.stats, now, false, s.window);
    if (i === 6) expect(target?.kbps).toBe(1400);
    if (age >= 3000) expect(target).toBeNull();
  }
});
it("requests full detail for native view even when CSS matches the current reduced raster", () => {
  const p = new MediaPath(), half = { ...q, raster_step: 1, coded_width: 960, coded_height: 540 };
  const s = sample(1);
  expect(p.measure(half, s, 1000).scale).toBe(1);
  expect(p.measure(half, { ...s, viewport: { ...s.viewport, native: true } }, 2000).scale).toBeUndefined();
});
it("keeps receiver history independent of the age of the last agent projection", async () => {
  const p = new MediaPath(), d = new DecoderQuality(), alone = vi.fn(async () => true);
  for (let i = 2; i <= 5; i++) {
    const v = { ...q, report_age_ms: i % 5 * 1000 }, s = sample(i, 10, 4);
    expect(await d.decide(v, s, i * 1000, alone, p.measure(v, s, i * 1000)))
      .toEqual(i === 5 ? { kbps: 2000, rasterStep: 1 } : undefined);
  }
  expect(alone).toHaveBeenCalledOnce();
});
it("restores busy native HEVC faster within the existing ceiling and preserves small screens", () => {
  const net = new DesktopQualityPolicy();
  for (let i = 0; i <= 6; i++) {
    const s = sample(i);
    expect(net.observeTarget({ ...q, applied_kbps: 1000 }, s.stats, i * 1000, false, s.window))
      .toEqual(i === 6 ? { kbps: 1400 } : null);
  }
  expect(net.observeTarget({ ...q, initial_width: 1024, initial_height: 768, transport_pressure: true,
    last_idr_bytes: 500000 }, frame(7), 7000)).toEqual({ kbps: 1000 });
});
