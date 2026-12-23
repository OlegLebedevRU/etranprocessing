import { useEffect, useState } from "react";
import { formatFileSize } from "./navigation";

export type Transfer = {
  name: string;
  kind: "upload" | "download";
  step: 1 | 2 | 3 | 4;
  phase: string;
  total?: number;
  bytes?: number;
  closing: boolean;
  result?: string;
};

// Each segment represents a confirmed stage. Signed PUT and remote writes have
// no byte events. Keep those segments indeterminate until the acknowledgement.
export function TransferProgress({ transfer }: { transfer: Transfer }) {
  const { kind, step, phase, bytes, total, closing } = transfer;
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  const measured = !closing && bytes !== undefined && total !== undefined && total > 0;
  const value = measured ? Math.floor(100 * bytes / total) : undefined;
  return <div className="fm-progress">
    <div>
      <strong>{kind === "upload" ? "На терминал" : "С терминала"} · этап {step} из 4</strong>
      <span>{seconds} с</span>
    </div>
    <div className="fm-segments">
      {[1, 2, 3, 4].map(n => n === step
        ? <progress key={n} aria-label={phase} value={value} max={100} />
        : <span key={n} data-done={n < step} />)}
    </div>
    <div role="status">{phase}</div>
    {!closing && total !== undefined && <div>
      <span>{measured && formatFileSize(bytes) + " из "}{formatFileSize(total)}</span>
      {measured && <strong>{value}%</strong>}
    </div>}
  </div>;
}
