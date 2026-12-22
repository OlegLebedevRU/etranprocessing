// Only motion may be coalesced. Never replay it across a command or a lease.
export function pointerMoves(send: (x: number, y: number) => void) {
  let last = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { x: number; y: number; at: number } | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = pending = undefined;
  };
  const flush = () => {
    const point = pending;
    cancel();
    const now = performance.now();
    if (!point || now - point.at > 100) return;
    last = now;
    send(point.x, point.y);
  };
  return {
    cancel, flush,
    move(x: number, y: number) {
      const at = performance.now();
      pending = { x, y, at };
      const wait = 100 - (at - last);
      if (wait <= 0) flush();
      else timer ??= setTimeout(flush, wait);
    },
  };
}
