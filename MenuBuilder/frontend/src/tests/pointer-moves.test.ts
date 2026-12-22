import { afterEach, expect, it, vi } from "vitest";
import { pointerMoves } from "../utils/pointerMoves";

afterEach(() => vi.useRealTimers());

it("keeps the newest point in a burst, flushes before a key and cancels across leases", () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const m = pointerMoves(send);
  for (let x = 0; x < 20; x++) m.move(x, 0);
  expect(send.mock.calls).toEqual([[0, 0]]);
  vi.advanceTimersByTime(100);
  m.move(22, 1);
  m.flush();
  m.move(23, 1);
  m.cancel();
  vi.advanceTimersByTime(200);
  expect(send.mock.calls).toEqual([[0, 0], [19, 0], [22, 1]]);
  expect(vi.getTimerCount()).toBe(0);
});

it("never delivers stale motion after a busy tab resumes", () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const m = pointerMoves(send);
  m.move(1, 0);
  m.move(2, 0);
  const clock = vi.spyOn(performance, "now").mockReturnValue(1200);
  try {
    vi.advanceTimersByTime(101);
    expect(send.mock.calls).toEqual([[1, 0]]);
  } finally { clock.mockRestore(); }
});
