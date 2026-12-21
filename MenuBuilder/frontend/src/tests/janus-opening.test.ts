import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JanusStreamingClient } from "../api/janusClient";

class Socket {
  static instances: Socket[] = [];
  static OPEN = 1;
  readyState = 0;
  onmessage: ((event: {data: string}) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  send = vi.fn();
  constructor() { Socket.instances.push(this); }
}

describe("opening a Janus socket", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Socket.instances = [];
    vi.stubGlobal("WebSocket", Socket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const target = { wsUrl: "ws://localhost/janus-ws", mountpointId: 1 };
  function client() {
    return new JanusStreamingClient({ onRemoteTrack: vi.fn() });
  }
  it("bounds retries without creating a session", async () => {
    const result = expect(client().start(target)).rejects.toThrow("трёх попыток");
    await vi.advanceTimersByTimeAsync(13000);
    await result;
    expect(Socket.instances).toHaveLength(3);
    for (const ws of Socket.instances) expect(ws.send).not.toHaveBeenCalled();
  });
  it("cancels a pending retry when the viewer leaves", async () => {
    const c = client();
    const result = expect(c.start(target)).rejects.toMatchObject({ name: "AbortError" });
    Socket.instances[0].onerror?.();
    await c.stop();
    await vi.advanceTimersByTimeAsync(13000);
    await result;
    expect(Socket.instances).toHaveLength(1);
  });
  it("creates exactly one Janus session after a successful retry", async () => {
    const c = client();
    const result = expect(c.start(target)).rejects.toThrow("stopped");
    Socket.instances[0].onclose?.();
    await vi.advanceTimersByTimeAsync(500);
    const ws = Socket.instances[1];
    ws.readyState = Socket.OPEN;
    ws.onopen?.();
    await Promise.resolve();
    expect(ws.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ws.send.mock.calls[0][0]).janus).toBe("create");
    await c.stop();
    await result;
  });
  it("replaces a stalled handshake before create and ignores a late open", async () => {
    const c = client();
    const result = expect(c.start(target)).rejects.toThrow("stopped");
    const first = Socket.instances[0];
    const lateOpen = first.onopen;
    await vi.advanceTimersByTimeAsync(1501);
    expect(first.close).toHaveBeenCalledOnce();
    expect(Socket.instances).toHaveLength(2);
    lateOpen?.();
    const next = Socket.instances[1];
    await vi.advanceTimersByTimeAsync(1200);
    next.readyState = Socket.OPEN;
    next.onopen?.();
    await Promise.resolve();
    expect(first.send).not.toHaveBeenCalled();
    expect(next.send).toHaveBeenCalledOnce();
    next.onclose?.();
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("prepares one socket without starting a session and reuses it on START", async () => {
    const c = client();
    const ready = c.prepare(target.wsUrl);
    const ws = Socket.instances[0];
    ws.readyState = Socket.OPEN;
    ws.onopen?.();
    await ready;
    await c.prepare(target.wsUrl);
    expect(ws.send).not.toHaveBeenCalled();
    const result = expect(c.start(target)).rejects.toThrow("stopped");
    await Promise.resolve();
    expect(Socket.instances).toHaveLength(1);
    expect(ws.send).toHaveBeenCalledTimes(1);
    await expect(c.start(target)).rejects.toThrow("already in use");
    await c.stop();
    await result;
  });

  it.each(["disconnect", "different path"])("replaces an unusable idle connection on %s", async reason => {
    const c = client();
    const ready = c.prepare(target.wsUrl);
    const first = Socket.instances[0];
    first.readyState = Socket.OPEN;
    first.onopen?.();
    await ready;
    if (reason === "disconnect") first.onclose?.();
    const result = expect(c.start({ ...target, wsUrl: reason === "disconnect" ? target.wsUrl : target.wsUrl + "/other" })).rejects.toThrow("stopped");
    const ws = Socket.instances[1];
    ws.readyState = Socket.OPEN;
    ws.onopen?.();
    await Promise.resolve();
    expect(first.send).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledOnce();
    await c.stop();
    await result;
  });

  it("closes a prepared socket when admission fails, without creating any session", async () => {
    const c = client();
    const ready = c.prepare(target.wsUrl);
    const first = Socket.instances[0];
    first.readyState = Socket.OPEN;
    first.onopen?.();
    await ready;
    await c.stop();
    expect(first.close).toHaveBeenCalledOnce();
    expect(first.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases a session once without sending commands to a removed handle", async () => {
    const close = vi.fn();
    vi.stubGlobal("RTCPeerConnection", class { close = close; });
    const c = client();
    const result = c.start(target);
    const ws = Socket.instances[0];
    ws.readyState = Socket.OPEN;
    ws.onopen?.();
    for (const janus of ["create", "attach", "message"]) {
      await Promise.resolve();
      const request = JSON.parse(ws.send.mock.calls.at(-1)![0]);
      expect(request.janus).toBe(janus);
      ws.onmessage?.({data: JSON.stringify({janus: "success", transaction: request.transaction, data: {id: 42}})});
    }
    await result;
    await c.stop();
    await c.stop();
    expect(ws.close).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(ws.send).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});
