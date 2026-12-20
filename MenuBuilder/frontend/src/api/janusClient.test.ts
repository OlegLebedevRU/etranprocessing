import { describe, expect, it, vi } from "vitest";
import { JanusStreamingClient } from "./janusClient";

function setup() {
  const pc = {
    getStats: vi.fn(async () => new Map([["video", {
      type: "inbound-rtp", kind: "video", framesDecoded: 12, nackCount: 3,
      timestamp: 500, pliCount: 2, freezeCount: 1,
    }]])),
    getReceivers: () => [],
  };
  const client: JanusStreamingClient = Object.assign(
    Object.create(JanusStreamingClient.prototype), { pc, isDestroyed: false },
  );
  return { client, pc };
}

describe("video receive stats", () => {
  it("shares one sample across consumers of a connection", async () => {
    const { client, pc } = setup();
    const results = await Promise.all([client.getVideoReceiveStats(), client.getVideoReceiveStats()]);
    expect(await client.getVideoReceiveStats()).toEqual(results[0]);
    expect(results[1]).toMatchObject({ framesDecoded: 12, nackCount: 3, pliCount: 2, freezeCount: 1 });
    expect(pc.getStats).toHaveBeenCalledTimes(1);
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
