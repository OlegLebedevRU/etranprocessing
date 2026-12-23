import { describe, expect, it, vi } from "vitest";
import { hasPcSessions, stopPcSessions, trackPcSession } from "../utils/pcSessions";
import { SessionLifecycleCoordinator } from "../utils/sessionLifecycle";

function session(pcSession: boolean, id: number) {
  const events = {
    onKeepaliveRequest: vi.fn(async () => {}),
    onReleaseRequest: vi.fn(async () => {}),
    onSessionTerminated: vi.fn(),
    onLeaseLost: vi.fn(),
  };
  const flow = new SessionLifecycleCoordinator(events);
  flow.startSession({ deviceId: id, leaseId: String(id), streamInstanceId: "test", pcSession });
  return { flow, events };
}

describe("L4Desk pilot expiry", () => {
  it("releases PC sessions once, leaves the camera running and lets a transfer finish", async () => {
    const screen = session(true, 1);
    const consoleSession = session(true, 2);
    const camera = session(false, 3);
    let transferring = true;
    const finish = trackPcSession(() => { if (!transferring) finish(); });
    try {
      stopPcSessions();
      expect(hasPcSessions()).toBe(true);
      transferring = false;
      stopPcSessions();
      expect(hasPcSessions()).toBe(false);
      for (const pc of [screen, consoleSession]) {
        expect(pc.flow.isActive).toBe(false);
        expect(pc.events.onReleaseRequest).toHaveBeenCalledTimes(1);
        expect(pc.events.onSessionTerminated).toHaveBeenCalledTimes(1);
      }
      expect(camera.flow.isActive).toBe(true);
      expect(camera.events.onReleaseRequest).not.toHaveBeenCalled();
    } finally {
      finish();
      await Promise.all([camera, screen, consoleSession].map(s => s.flow.stopSession()));
    }
  });

  it("forgets an old screen when a camera replaces it", async () => {
    const { flow, events } = session(true, 1);
    try {
      flow.startSession({ deviceId: 2, leaseId: "camera", streamInstanceId: "new" });
      expect(hasPcSessions()).toBe(false);
      stopPcSessions();
      expect(events.onSessionTerminated).not.toHaveBeenCalled();
      expect(flow.isActive).toBe(true);
    } finally {
      await flow.stopSession();
    }
  });
});
