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
