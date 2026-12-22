import { expect, it, vi } from "vitest";
import type { FmOperation } from "../api/fileManager";
import { waitForFileState } from "../routes/files/session";
import { publishChange } from "../utils/portalChanges";

const snapshot = (state: string) => ({ state } as FmOperation);

it("coalesces hints during the read and still requires an authorized snapshot", async () => {
  const status = vi.fn().mockImplementationOnce(async () => {
    publishChange(7, ["files"]);
    publishChange(7, ["command"]);
    return snapshot("pending");
  }).mockResolvedValue(snapshot("active"));
  const result = await waitForFileState({ device: 7, status }, "lease", new AbortController().signal, "active", 500);
  expect(result.state).toBe("active");
  expect(status).toHaveBeenCalledTimes(2);
});

it("cancels the outstanding status request at deadline", async () => {
  const status = vi.fn((_id: string, signal?: AbortSignal) =>
    new Promise<FmOperation>((_, reject) => signal!.addEventListener("abort", reject)));
  await expect(waitForFileState({ device: 7, status }, "lease", new AbortController().signal, "active", 30))
    .rejects.toThrow("fm_ack_timeout");
  expect(status).toHaveBeenCalledOnce();
});

it("does not accept an obsolete lease or hints for another device", async () => {
  const controller = new AbortController();
  const status = vi.fn().mockResolvedValue(snapshot("active"));
  const result = waitForFileState({ device: 7, status }, "lease", controller.signal,
    state => !!state.applied_expires_at);
  await vi.waitFor(() => expect(status).toHaveBeenCalledOnce(), { timeout: 2000 });
  publishChange(8, ["files"]);
  await new Promise(resolve => setTimeout(resolve, 5));
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(status).toHaveBeenCalledOnce();
});

it("recovers without WebSocket and stops on a failed operation", async () => {
  const status = vi.fn().mockResolvedValueOnce(snapshot("pending")).mockResolvedValue(snapshot("failed"));
  await expect(waitForFileState({ device: 7, status }, "lease", new AbortController().signal, "active", 500, 5))
    .rejects.toThrow("fm_operation_failed");
  expect(status).toHaveBeenCalledTimes(2);
});

it("coalesces ticket and applied hints, never starts a read after cancellation", async () => {
  vi.useFakeTimers();
  try {
    const status = vi.fn().mockResolvedValue(snapshot("active"));
    const controller = new AbortController();
    const first = waitForFileState({ device: 7, status }, "lease", controller.signal, "active");
    publishChange(7, ["files"]);
    await vi.advanceTimersByTimeAsync(150);
    publishChange(7, ["files"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(status).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(75);
    expect((await first).state).toBe("active");
    expect(status).toHaveBeenCalledOnce();
    const cancelled = waitForFileState({ device: 7, status }, "lease", controller.signal, "active");
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    expect(status).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
