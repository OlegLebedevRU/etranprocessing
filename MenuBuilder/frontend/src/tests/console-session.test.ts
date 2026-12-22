import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConsoleSession } from "../utils/consoleSession";

const api = vi.hoisted(() => ({ acquire: vi.fn(), release: vi.fn(), hide: vi.fn() }));
vi.mock("../api/video", () => ({
  acquireControlLease: api.acquire, releaseControlLease: api.release, keepaliveControlLease: vi.fn(),
}));
vi.mock("../utils/videoPublisher", () => ({ releaseOnPageHide: api.hide }));
vi.mock("../api/devices", () => ({ getDiagnosticsWsUrl: () => "ws://localhost/" }));

let socket: Socket;
class Socket {
  static OPEN = 1;
  readyState = 1;
  send = vi.fn();
  close = vi.fn();
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor() { socket = this; }
  emit(packet: object) { this.onmessage?.({ data: JSON.stringify(packet) }); }
}

let s: ConsoleSession;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("WebSocket", Socket);
  api.acquire.mockResolvedValue({ lease_id: "lease" });
  s = new ConsoleSession(7, "sn", 2, "browser", vi.fn());
});
afterEach(async () => { await s.disconnect(); vi.unstubAllGlobals(); });

it("preserves chunks and rejects other output, duplicates and a second run", async () => {
  await s.connect();
  socket.onopen!();
  expect(s.run("help", "linux", 15)).toBe(true);
  expect(s.run("help", "linux", 15)).toBe(false);
  const { session_id } = JSON.parse(socket.send.mock.calls[0][0]);
  const out = { type: "output", session_id, seq: 1, data: "ab" };
  socket.emit({ ...out, session_id: "old" });
  socket.emit(out);
  socket.emit(out);
  socket.emit({ ...out, seq: 3, data: "c", eof: true, exit_code: 0 });
  expect(s.buffer.snapshot().map(e => e.text).join("")).toBe("abc\n");
  expect(s.profile).toMatchObject({ bytes: 3, exit: 0, duplicates: 1, gaps: 1 });
  expect(s.phase).toBe("ready");
});
it("sends a single cancel and release on page hide", async () => {
  await s.connect();
  socket.onopen!();
  s.run("demo", "linux", 30);
  s.cancel();
  s.pageHide();
  await s.disconnect();
  expect(socket.send).toHaveBeenCalledTimes(2);
  expect(api.hide).toHaveBeenCalledTimes(1);
  expect(api.release).not.toHaveBeenCalled();
});
it("returns late lease without opening a socket", async () => {
  const opening = s.connect();
  await s.disconnect();
  await opening;
  expect(s.phase).toBe("offline");
  expect(api.release).toHaveBeenCalledWith(7, "lease");
});
