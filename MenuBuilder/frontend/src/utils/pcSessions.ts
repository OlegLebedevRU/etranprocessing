// Browser lifecycle only. The server calculates the allowance from confirmed sessions.
const sessions = new Set<() => void>();
const listeners = new Set<() => void>();

export function watchPcSessions(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function refreshPcTime() {
  listeners.forEach(listener => listener());
}
export function trackPcSession(stop: () => void) {
  sessions.add(stop);
  refreshPcTime();
  return () => {
    if (sessions.delete(stop)) refreshPcTime();
  };
}
export const hasPcSessions = () => sessions.size > 0;
export function stopPcSessions() {
  for (const stop of [...sessions]) stop();
}
