import { afterEach, expect, it, vi } from "vitest";
import { interval, VideoReceiveMonitor } from "../utils/videoReceive";
import { DecoderQuality } from "../utils/decoderQuality";
import type { RuntimeQuality } from "../api/video";

const start = { timestamp: 0, framesDecoded: 0, framesReceived: 0, framesDropped: 0, packetsReceived: 0, packetsLost: 0,
  freezeCount: 0, displayed: 0, totalDecodeTime: 0, jitterBufferDelay: 0, jitterBufferEmittedCount: 0, totalProcessingDelay: 0 };
const normal = { ...start, timestamp: 1000, framesReceived: 20, framesDecoded: 20, displayed: 19, packetsReceived: 200,
  totalDecodeTime: .04, jitterBufferDelay: .3, jitterBufferEmittedCount: 20, totalProcessingDelay: .4 };
const slow = { ...normal, framesDecoded: 10, framesDropped: 8, displayed: 9, totalDecodeTime: .4 };
const good = { stats: normal, visible: true, window: interval(start, normal) };
const bad = { stats: slow, visible: true, window: interval(start, slow) };
const desktop: RuntimeQuality = { available: true, raster_available: true, initial_width: 1920, initial_height: 1080,
  raster_step: 0, transport_available: true, transport_pressure: false, applied_kbps: 2000, ceiling_kbps: 2000,
  status: "nominal", report_age_ms: 0 };
const camera: RuntimeQuality = { ...desktop, raster_available: false, quality_revision: "l4-quality/1.0.0",
  persistence: "volatile", report: { supported_targets: ["size","target_fps"],
    actual: { coded_width: 1920, coded_height: 1080, nominal_fps: 20, configured: { size: "", target_fps: 0 } } } };
const alone = async () => true;
async function pressure(p: DecoderQuality, q = desktop, single = alone, sample = bad) {
  expect(await p.decide(q, sample, 1000, single)).toBeUndefined();
  expect(await p.decide(q, sample, 2000, single)).toBeUndefined();
  return p.decide(q, sample, 3000, single);
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("separates player drops from RTP and decoder loss, ignores resets and small fluctuations", () => {
  const a = { ...start, playbackDrops: 5 };
  const b = { ...normal, displayed: 16, playbackDrops: 9 };
  expect(interval(a, b)).toMatchObject({ playbackDrops: 4, dropped: 0, renderLimited: true, overloaded: false });
  expect(interval(a, { ...b, playbackDrops: 1 })).toMatchObject({ display: undefined, renderLimited: false });
  expect(interval(a, { ...b, playbackDrops: 6, displayed: 19 })?.renderLimited).toBe(false);
  expect(interval(a, { ...b, packetsLost: 10 })?.renderLimited).toBe(false);
  expect(interval(a, { ...slow, displayed: 5, playbackDrops: 10 })).toMatchObject({ overloaded: true, renderLimited: false });
});

it("normalizes counters, recognizes local overload and rejects loss, resets and long gaps", () => {
  expect(good.window).toMatchObject({ fps: 20, display: 19, decodeMs: 2, bufferMs: 15, processingMs: 20, overloaded: false });
  expect(bad.window).toMatchObject({ fps: 10, decodeMs: 40, overloaded: true });
  for (const patch of [{ packetsLost: 10 }, { totalDecodeTime: undefined }, { framesReceived: 0 }, { totalDecodeTime: .01 }])
    expect(interval(start, { ...slow, ...patch })?.overloaded).toBe(false);
  for (const patch of [{ timestamp: 4000 }, { timestamp: 0 }, { ssrc: 2 }, { id: "new" }, { framesDecoded: -1 }])
    expect(interval(start, { ...slow, ...patch })).toBeUndefined();
});

it("samples once for all listeners, survives a missing report and stops with an outstanding sample", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { visibilityState: "visible" });
  let release!: () => void;
  const getVideoReceiveStats = vi.fn().mockResolvedValueOnce(start).mockResolvedValueOnce(normal)
    .mockRejectedValueOnce(new Error()).mockImplementation(() => new Promise(resolve => { release = () => resolve(slow); }));
  const monitor = new VideoReceiveMonitor(), a = vi.fn(), b = vi.fn();
  const off = monitor.subscribe(a);
  monitor.subscribe(b);
  const stop = monitor.start({ getVideoReceiveStats }, null);
  await vi.advanceTimersByTimeAsync(10);
  const frame = (receiveTime?: number) => ({ receiveTime, expectedDisplayTime: 300 } as VideoFrameCallbackMetadata);
  monitor.observeFrame(320, frame(150));
  monitor.observeFrame(290, frame(250));
  monitor.observeFrame(330, frame());
  monitor.observeFrame(310, frame(301));
  await vi.advanceTimersByTimeAsync(1090);
  expect(a.mock.calls[1][0].presentation).toEqual({ count: 2, playoutMs: 100, callbackLateMs: 10 });
  expect(a).toHaveBeenCalledTimes(2);
  expect(a.mock.calls[1][0]).toBe(b.mock.calls[1][0]);
  off();
  await vi.advanceTimersByTimeAsync(4000);
  expect(getVideoReceiveStats).toHaveBeenCalledTimes(4);
  stop(); release();
  await vi.advanceTimersByTimeAsync(5000);
  expect(a).toHaveBeenCalledTimes(2);
  expect(b).toHaveBeenCalledTimes(3);
  expect(b.mock.calls[2][0].presentation).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it("avoids stale, shared, hidden, persistent and unsupported changes", async () => {
  const never = vi.fn(alone);
  for (const q of [{ ...desktop, status: "pending" as const }, { ...desktop, report_age_ms: 3001 },
    { ...desktop, raster_available: false }, { ...desktop, transport_pressure: true }, { ...camera, persistence: "camera_config" }])
    expect(await pressure(new DecoderQuality(), q, never)).toBeUndefined();
  expect(await pressure(new DecoderQuality(), desktop, never, { ...bad, visible: false })).toBeUndefined();
  expect(never).not.toHaveBeenCalled();
  expect(await pressure(new DecoderQuality(), desktop, async () => false)).toBeUndefined();
});

it("lowers a desktop by one step, then restores when another viewer arrives", async () => {
  const decoder = new DecoderQuality();
  expect(await pressure(decoder)).toEqual({ kbps: 2000, rasterStep: 1 });
  decoder.accepted(desktop, 3000);
  const half = { ...desktop, raster_step: 1 };
  expect(await decoder.decide(half, bad, 4000, alone)).toBeUndefined();
  expect(await decoder.decide(half, bad, 8000, async () => false)).toEqual({ kbps: 2000, rasterStep: 0 });
  decoder.accepted(half, 8000);
  for (let i=9; i<38; i++) expect(await decoder.decide(desktop, bad, i*1000, alone)).toBeUndefined();
});

it("prefers reversible camera size, retains Auto and falls back to supported integer fps", async () => {
  const decoder = new DecoderQuality();
  expect(await pressure(decoder, camera)).toMatchObject({ scale: { size: "960x540" } });
  decoder.accepted(camera, 3000);
  for (let i=4; i<18; i++) expect(await decoder.decide(camera, good, i*1000, alone)).toBeUndefined();
  expect(await decoder.decide(camera, good, 18000, alone)).toMatchObject({ scale: { size: "" } });
  const fpsOnly = { ...camera, report: { ...camera.report, supported_targets: ["target_fps"] } };
  expect(await pressure(new DecoderQuality(), fpsOnly)).toMatchObject({ scale: { target_fps: 10 } });
});
