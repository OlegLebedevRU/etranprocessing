import type { fmApi, FmOperation } from "../../api/fileManager";
import { onChange } from "../../utils/portalChanges";

// A hint can arrive while a snapshot is in flight. Coalesce hints, never trust them as ACKs.
export async function waitForFileState(
  api: Pick<ReturnType<typeof fmApi>, "device" | "status">, id: string, parent: AbortSignal,
  expected: string | ((state: FmOperation) => boolean), timeout = 45000, fallback = 3000,
): Promise<FmOperation> {
  const deadline = AbortSignal.timeout(timeout);
  const signal = AbortSignal.any([parent, deadline]);
  // Session creation and ticket issuance also publish "files". Let this burst
  // settle before the first read; a silent socket must not stall admission.
  const session = expected === "active" || typeof expected === "function";
  let dirty = false;
  let wake: (() => void) | undefined;
  const off = onChange(api.device, session ? ["files"] : ["files", "command"], () => { dirty = true; wake?.(); });
  const pause = (ms: number, settle = false) => new Promise<void>(resolve => {
    let quiet: ReturnType<typeof setTimeout>;
    const finish = () => {
      clearTimeout(limit);
      clearTimeout(quiet);
      signal.removeEventListener("abort", finish);
      wake = undefined;
      resolve();
    };
    const limit = setTimeout(finish, ms);
    wake = settle ? () => {
      clearTimeout(quiet);
      // PB batches commits for 150 ms. One extra window combines grant and ACK.
      quiet = setTimeout(finish, 175);
    } : finish;
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
  try {
    if (session) await pause(Math.min(550, timeout / 4), true);
    for (;;) {
      signal.throwIfAborted();
      dirty = false;
      const result = await api.status(id, signal);
      signal.throwIfAborted();
      if (["failed", "cancelled"].includes(result.state)) throw new Error(result.error_code || "fm_operation_failed");
      if (typeof expected === "string" ? result.state === expected : expected(result)) return result;
      if (!dirty) await pause(fallback);
    }
  } catch (error) {
    if (deadline.aborted) throw new Error("fm_ack_timeout");
    throw error;
  } finally { off(); }
}
