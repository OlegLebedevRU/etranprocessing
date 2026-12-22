import { describe, expect, it, vi } from "vitest";
import { JanusStreamingClient } from "./janusClient";

function setup() {
  const pc = {
    getStats: vi.fn(async () => new Map([["video", {
      type: "inbound-rtp", kind: "video", framesDecoded: 12, nackCount: 3,
      timestamp: 500, pliCount: 2, freezeCount: 1,
    }]])),
    getReceivers: () => [],
    connectionState: "connected",
  };
  const client: JanusStreamingClient = Object.assign(
    Object.create(JanusStreamingClient.prototype), { pc, isDestroyed: false },
  );
  return { client, pc };
}

describe("video receive stats", () => {
  it("uses only the selected peer transport for round-trip time", async () => {
    const { client, pc } = setup();
    const stats = await pc.getStats();
    Object.assign(stats.get("video")!, { transportId: "t" });
    const records: Map<string, unknown> = stats;
    records.set("other", { currentRoundTripTime: 9 });
    records.set("t", { selectedCandidatePairId: "pair" });
    records.set("pair", { currentRoundTripTime: 0.045 });
    pc.getStats.mockResolvedValue(stats);
    expect((await client.getVideoReceiveStats())?.rttMs).toBe(45);
    records.delete("pair");
    expect((await client.getVideoReceiveStats())?.rttMs).toBeUndefined();
  });

  it("reports Janus video age only for the current peer and mount", async () => {
    const { client } = setup();
    const info = { id: 8, viewers: 2, media: [{ type: "audio", age_ms: 10 }, { type: "video", age_ms: 71 }] };
    const sendTransaction = vi.fn().mockResolvedValue({ plugindata: { data: { info } } });
    Object.assign(client, { mountpoint: 8, sendTransaction });
    expect(await client.streamInfo()).toEqual({ viewers: 2, videoAgeMs: 71 });
    const pending = client.streamInfo();
    Object.assign(client, { pc: setup().pc });
    expect(await pending).toBeUndefined();
    info.id = 7;
    expect(await client.streamInfo()).toBeUndefined();
  });
  it("returns inbound counters for the shared monitor", async () => {
    const { client, pc } = setup();
    expect(await client.getVideoReceiveStats()).toMatchObject({ framesDecoded: 12, nackCount: 3, pliCount: 2, freezeCount: 1 });
    expect(pc.getStats).toHaveBeenCalledTimes(1);
  });

  it("requires a matching Janus mount and an explicit sole viewer", async () => {
    const { client } = setup();
    const sendTransaction = vi.fn();
    Object.assign(client, { mountpoint: 9, sendTransaction });
    for (const [id, viewers, expected] of [[9, 1, true], [8, 1, false], [9, 2, false], [9, undefined, false]]) {
      sendTransaction.mockResolvedValueOnce({ plugindata: { data: { info: { id, viewers } } } });
      expect(await client.singleViewer()).toBe(expected);
    }
    sendTransaction.mockRejectedValueOnce(new Error());
    expect(await client.singleViewer()).toBe(false);
  });

  it("discards a late sample after replacing the peer", async () => {
    const { client } = setup();
    const pending = client.getVideoReceiveStats();
    const { pc } = setup();
    Object.assign(client, { pc });
    expect(await pending).toBeNull();
    expect(await client.getVideoReceiveStats()).toMatchObject({ framesDecoded: 12 });
    expect(pc.getStats).toHaveBeenCalledTimes(1);
  });
});
