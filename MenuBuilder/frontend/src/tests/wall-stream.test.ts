import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StartQueue, WallStream } from "../utils/wallStream";
import { acquirePublisher } from "../utils/videoPublisher";

const f = vi.hoisted(() => ({
  acquire: vi.fn(), start: vi.fn(), stop: vi.fn(), release: vi.fn(), prepare: vi.fn(),
  play: vi.fn(), detach: vi.fn(), closed: vi.fn(), watch: vi.fn(), renew: vi.fn(),
  viewer: vi.fn(),
}));
vi.mock("../api/video", () => ({
  acquireControlLease: f.acquire, startDeviceStream: f.start, stopDeviceStream: f.stop,
  getVideoWatchSnapshot: async () => null,
  releaseControlLease: f.release, keepaliveControlLease: f.renew, getJanusWsUrl: (s: string) => s,
}));
vi.mock("../utils/portalSocket", () => ({ watchPortalView: f.watch }));
vi.mock("../utils/browserVideoCodecs", () => ({ browserVideoCodecs: () => ({ h264: true }) }));
vi.mock("../api/janusClient", () => ({
  JanusStreamingClient: class {
    constructor(options: unknown) { f.viewer(options); }
    prepare = f.prepare;
    start = f.play;
    stop = f.closed;
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

const lease = { lease_id: "lease-a", keepalive_sec: 20 };
const started = { stream_instance_id: "first", media: { janus_ws: "/ws", mountpoint_id: 7 } };
const source = "desktop:disp:l4rt2-42";

describe("private wall", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    f.acquire.mockResolvedValue(lease);
    f.start.mockResolvedValue(started);
    f.release.mockResolvedValue(undefined);
    f.watch.mockReturnValue(f.detach);
  });
  afterEach(() => vi.useRealTimers());

  it("uses the shared desktop contract without opening input, ignores old epochs and stops exactly once", async () => {
    const changed = vi.fn();
    const tile = new WallStream(12, source, changed);
    const ready = tile.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.acquire).toHaveBeenCalledWith(12, "stream", 60, undefined, "desktop");
    expect(f.start).toHaveBeenCalledWith(12, expect.objectContaining({
      source_id: "disp:l4rt2-42", mode: "desktop", profile: "low", codec_policy: "auto", lease_id: "lease-a",
    }), expect.any(String));
    const receive = f.watch.mock.calls[0][1];
    receive({ type: "invalidate", stream: { stream_instance_id: "old", state: "stopped" } });
    expect(f.stop).not.toHaveBeenCalled();
    receive({ type: "invalidate", stream: { stream_instance_id: "first", state: "stopped" } });
    await Promise.all([ready, tile.close(), tile.close()]);
    expect(f.detach).toHaveBeenCalledOnce();
    expect(f.stop).toHaveBeenCalledExactlyOnceWith(12, "lease-a");
    expect(f.release).toHaveBeenCalledExactlyOnceWith(12, "lease-a");
    expect(f.closed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("repairs only the viewer once, stops after a second failure and ignores late events", async () => {
    const tile = new WallStream(12, source, vi.fn());
    const ready = tile.start();
    await vi.advanceTimersByTimeAsync(0);
    const client = f.viewer.mock.calls[0][0];
    client.onRemoteTrack({});
    tile.frame();
    await ready;
    await vi.advanceTimersByTimeAsync(5500);
    const restart = vi.fn().mockResolvedValue(undefined);
    client.onIceFailed(restart);
    tile.frame();
    expect(f.acquire).toHaveBeenCalledOnce();
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.stop).not.toHaveBeenCalled();
    client.onIceFailed(restart);
    await vi.advanceTimersByTimeAsync(0);
    client.onIceFailed(restart);
    expect(restart).toHaveBeenCalledOnce();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds recovery when negotiation succeeds but no frame arrives", async () => {
    const tile = new WallStream(12, source, vi.fn());
    const ready = tile.start();
    await vi.advanceTimersByTimeAsync(0);
    f.viewer.mock.calls[0][0].onIceFailed(async () => {});
    await vi.advanceTimersByTimeAsync(20_001);
    await ready;
    expect(f.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases a late lease without START after cancellation", async () => {
    const late = deferred<typeof lease>();
    f.acquire.mockReturnValueOnce(late.promise);
    const tile = new WallStream(8, source, vi.fn());
    void tile.start();
    await vi.advanceTimersByTimeAsync(0);
    const done = tile.close();
    late.resolve(lease);
    await done;
    expect(f.start).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledExactlyOnceWith(8, lease.lease_id);
  });

  it("waits for START before STOP and never attaches to a cancelled stream", async () => {
    const late = deferred<typeof started>();
    f.start.mockReturnValueOnce(late.promise);
    const tile = new WallStream(9, source, vi.fn());
    void tile.start();
    await vi.advanceTimersByTimeAsync(0);
    const done = tile.close();
    expect(f.stop).not.toHaveBeenCalled();
    late.resolve(started);
    await done;
    expect(f.play).not.toHaveBeenCalled();
    expect(f.stop).toHaveBeenCalledExactlyOnceWith(9, lease.lease_id);
    expect(f.release).toHaveBeenCalledOnce();
  });

  it("limits simultaneous starts, skips cancelled queued slots and releases on missing first frame", async () => {
    const queue = new StartQueue();
    const tiles = [1,2,3,4].map(id => new WallStream(id, source, vi.fn()));
    const done = tiles.map(tile => queue.enqueue(tile.start));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.start).toHaveBeenCalledTimes(2);
    await tiles[2].close();
    await vi.advanceTimersByTimeAsync(91_000);
    await Promise.all(done);
    expect(f.start.mock.calls.map(args => args[0])).toEqual([1,2,4]);
    expect(f.release).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps camera admission and legacy USB channel selection intact", async () => {
    const cam = await acquirePublisher(7, "camera:cam:ip000001", true);
    await cam.start("default", "h264", "ticket");
    expect(f.acquire).toHaveBeenCalledWith(7, "stream", 60, undefined, "camera");
    expect(f.start).toHaveBeenCalledWith(7, expect.objectContaining({
      mode: "camera", source_id: "cam:ip000001", camera_admission_ticket: "ticket",
    }), expect.any(String));
    const usb = await acquirePublisher(8, "usb-camera:cam:01");
    await usb.start("low", "auto");
    expect(f.acquire).toHaveBeenCalledWith(8, "stream", undefined, undefined, undefined);
    expect(f.start).toHaveBeenCalledWith(8, expect.objectContaining({ mode: "usb-camera", source_id: "cam:01" }), undefined);
  });
});
