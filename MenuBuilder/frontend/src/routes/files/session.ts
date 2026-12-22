import type { fmApi, FmOperation } from "../../api/fileManager";
import { onChange } from "../../utils/portalChanges";

// A hint can arrive while a snapshot is in flight. Coalesce hints, never trust them as ACKs.
export async function waitForFileState(
  api: Pick<ReturnType<typeof fmApi>, "device" | "status">, id: string, parent: AbortSignal,
  expected: string | ((state: FmOperation) => boolean), timeout = 45000, fallback = 3000,
): Promise<FmOperation> {
  const deadline = AbortSignal.timeout(timeout);
  const signal = AbortSignal.any([parent, deadline]);
  let dirty = false;
  let wake: (() => void) | undefined;
  const off = onChange(api.device, ["command", "files"], () => { dirty = true; wake?.(); });
  try {
    for (;;) {
      signal.throwIfAborted();
      dirty = false;
      const result = await api.status(id, signal);
      signal.throwIfAborted();
      if (["failed", "cancelled"].includes(result.state)) throw new Error(result.error_code || "fm_operation_failed");
      if (typeof expected === "string" ? result.state === expected : expected(result)) return result;
      if (dirty) continue;
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          wake = undefined;
          resolve();
        };
        const timer = setTimeout(finish, fallback);
        wake = finish;
        signal.addEventListener("abort", finish, { once: true });
      });
    }
  } catch (error) {
    if (deadline.aborted) throw new Error("fm_ack_timeout");
    throw error;
  } finally { off(); }
}
