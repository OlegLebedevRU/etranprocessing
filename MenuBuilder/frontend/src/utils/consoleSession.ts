import { getDiagnosticsWsUrl } from "../api/devices";
import { acquireControlLease, keepaliveControlLease, releaseControlLease } from "../api/video";
import { SessionLifecycleCoordinator } from "./sessionLifecycle";
import { releaseOnPageHide } from "./videoPublisher";

export type Phase = "offline" | "connecting" | "ready" | "running" | "cancelling" | "closing";
export type Shell = "cmd" | "powershell" | "linux";
export type Entry = { kind: "out" | "err" | "note"; text: string };
export type Profile = {
  leaseMs?: number; socketMs?: number; firstMs?: number; totalMs?: number;
  bytes: number; pieces: number; duplicates: number; gaps: number; truncated: boolean;
  exit?: number; dropped: boolean;
};
export const initialProfile = (): Profile => ({
  bytes: 0, pieces: 0, duplicates: 0, gaps: 0, truncated: false, dropped: false,
});
const outputLimit = 1024 * 1024;
const encoder = new TextEncoder();
const elapsed = (at: number) => Math.round(performance.now() - at);
type Packet = {
  type: string; session_id?: string; sn?: string; status?: string; error?: string;
  kind?: string; stream?: string; data?: string; seq?: number; eof?: boolean;
  exit_code?: number; truncated?: boolean; encoding?: string;
};

export class ConsoleBuffer {
  entries: Entry[] = [];
  private size = 0;
  private first = 0;
  clear() { this.size = this.first = 0; this.entries = []; }
  append(kind: Entry["kind"], text: string): boolean {
    if (!text) return false;
    // Chunks are not lines. Preserve indentation and boundaries across MQTT packets.
    const last = this.entries.at(-1);
    if (last?.kind === kind && last.text.length + text.length <= 16384) last.text += text;
    else this.entries.push({ kind, text });
    this.size += text.length;
    const before = this.first;
    while (this.size > outputLimit || this.entries.length - this.first > 1024)
      this.size -= this.entries[this.first++].text.length;
    const dropped = before !== this.first;
    if (this.first > 64) { this.entries = this.entries.slice(this.first); this.first = 0; }
    return dropped;
  }
  snapshot() { return this.entries.slice(this.first); }
}

export class ConsoleSession {
  readonly buffer = new ConsoleBuffer();
  profile = initialProfile();
  phase: Phase = "offline";
  problem = "";
  private generation = 0;
  private ws?: WebSocket;
  private lease?: string;
  private command?: { id?: string; at: number; log: boolean; seq: Set<number>; max?: number };
  private timer?: ReturnType<typeof setTimeout>;
  private closing?: Promise<void>;
  private readonly lifecycle = new SessionLifecycleCoordinator({
    onKeepaliveRequest: keepaliveControlLease,
    onReleaseRequest: async (id, lease) => {
      if (this.lease !== lease) return;
      this.lease = undefined;
      await releaseControlLease(id, lease);
    },
    onSessionTerminated: () => void this.disconnect("Сеанс завершён"),
    onLeaseLost: () => void this.disconnect("Аренда завершена. Подключитесь снова."),
  });

  constructor(readonly device: number, readonly sn: string, readonly org: number,
    readonly session: string, private changed: () => void) {}

  private add(kind: Entry["kind"], text: string) {
    this.profile.dropped = this.buffer.append(kind, text) || this.profile.dropped;
  }
  private setPhase(phase: Phase) { this.phase = phase; this.changed(); }
  clear() { this.buffer.clear(); this.profile.dropped = false; this.changed(); }

  async connect(journal = false) {
    if (this.phase !== "offline" || !this.device || !this.sn || !this.session) return;
    const gen = ++this.generation;
    this.problem = "";
    this.profile = initialProfile();
    this.setPhase("connecting");
    const start = performance.now();
    try {
      const lease = await acquireControlLease(this.device, "console", undefined, this.session, undefined, journal);
      if (gen !== this.generation) {
        await releaseControlLease(this.device, lease.lease_id);
        return;
      }
      this.lease = lease.lease_id;
      this.profile.leaseMs = elapsed(start);
      this.lifecycle.startSession({
        pcSession: !journal,
        deviceId: this.device, leaseId: lease.lease_id, streamInstanceId: lease.lease_id,
        keepaliveIntervalMs: Math.max(1000, (lease.keepalive_sec || 10) * 1000),
      });
      const began = performance.now();
      const ws = new WebSocket(getDiagnosticsWsUrl(this.sn, this.org, lease.lease_id, this.session));
      this.ws = ws;
      this.timer = setTimeout(() => void this.disconnect("Сервер не ответил за 10 секунд"), 10000);
      ws.onopen = () => {
        if (gen !== this.generation) return;
        clearTimeout(this.timer);
        this.profile.socketMs = elapsed(began);
        this.setPhase("ready");
      };
      ws.onmessage = event => {
        if (gen !== this.generation) return;
        try { this.receive(JSON.parse(event.data)); }
        catch { void this.disconnect("Некорректное сообщение диагностики"); }
      };
      ws.onclose = event => {
        if (gen === this.generation) void this.disconnect(event.code === 4401 ? "Срок входа истёк" : "Соединение прервано");
      };
    } catch (error) {
      if (gen !== this.generation) return;
      const status = (error as {response?: {status?: number}})?.response?.status;
      const code = (error as {response?: {data?: {detail?: {code?: string}}}})?.response?.data?.detail?.code;
      await this.disconnect(code === "pilot_time_exhausted" ? "Нажмите «Продлить», чтобы продолжить бесплатно." :
        status === 409 ? "Консоль занята. Завершите предыдущую сессию." :
        status === 403 ? "Нет доступа к консоли этого терминала" : "Не удалось подключиться к консоли");
    }
  }

  private send(body: object) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try { this.ws.send(JSON.stringify(body)); return true; }
    catch { return false; }
  }

  run(text: string, shell: Shell, ttl: number, log = false) {
    if (this.phase !== "ready" || this.command || (!log && !text.trim())) return false;
    const id = log ? undefined : crypto.randomUUID();
    const sent = this.send(log ? { type: "start_log", ttl_sec: ttl } : {
      type: "exec", session_id: id, command_id: "raw_cmd", command_line: text, shell,
      ttl_sec: ttl, max_output_bytes: outputLimit, sn: this.sn,
    });
    if (!sent) { void this.disconnect("Команда не отправлена"); return false; }
    this.command = { id, log, at: performance.now(), seq: new Set() };
    const { leaseMs, socketMs, dropped } = this.profile;
    this.profile = { ...initialProfile(), leaseMs, socketMs, dropped };
    this.problem = "";
    this.setPhase("running");
    this.timer = setTimeout(() => {
      this.cancel();
      void this.disconnect("Нет подтверждения завершения. Проверьте состояние терминала.");
    }, (ttl + 3) * 1000);
    return true;
  }

  private receive(m: Packet) {
    const cmd = this.command;
    if (!cmd || (m.sn && m.sn !== this.sn)) return;
    if (cmd.log && !cmd.id && m.type === "status" && m.status === "started" && m.session_id)
      cmd.id = m.session_id;
    if (m.session_id !== cmd.id && !(m.type === "error" && !m.session_id)) return;
    if (m.type === "error") {
      this.problem = m.error === "session_expired" ? "Время выполнения истекло" :
        m.error === "output_overflow" ? "Вывод превысил лимит" : "Служба диагностики отклонила запрос";
      this.finish();
      return;
    }
    if (!cmd.id || m.type !== "output" || !Number.isSafeInteger(m.seq) || m.seq! < 0) return;
    const seq = m.seq!;
    if (cmd.seq.has(seq)) { this.profile.duplicates++; return; }
    if (cmd.seq.size >= 65536) { void this.disconnect("Слишком много фрагментов"); return; }
    cmd.seq.add(seq);
    if (cmd.max !== undefined && seq > cmd.max + 1) this.profile.gaps += seq - cmd.max - 1;
    if (cmd.max !== undefined && seq < cmd.max) {
      this.problem = "Нарушена последовательность вывода";
      if (!m.eof) { this.changed(); return; }
    }
    cmd.max = seq;
    this.profile.pieces++;
    if (m.data) {
      const data = m.encoding === "base64" ? new TextDecoder().decode(Uint8Array.from(atob(m.data), c => c.charCodeAt(0))) : m.data;
      if (typeof data !== "string") throw Error("invalid output");
      this.profile.firstMs ??= elapsed(cmd.at);
      this.profile.bytes += encoder.encode(data).length;
      this.add(m.kind === "error" || m.kind === "stderr" || m.stream === "stderr" ? "err" : "out", data);
    }
    this.profile.truncated ||= !!m.truncated;
    if (m.eof) {
      if (Number.isInteger(m.exit_code)) this.profile.exit = m.exit_code;
      if (!cmd.log && this.profile.exit === undefined) this.problem = "Код завершения не получен";
      this.finish();
    } else this.changed();
  }

  private finish() {
    clearTimeout(this.timer);
    if (this.command) this.profile.totalMs = elapsed(this.command.at);
    this.command = undefined;
    if (this.buffer.entries.length && !this.buffer.entries.at(-1)?.text.endsWith("\n")) this.add("out", "\n");
    if (this.profile.exit) this.add("err", `Код завершения ${this.profile.exit}\n`);
    this.setPhase("ready");
  }

  cancel() {
    const cmd = this.command;
    if (!cmd || this.phase !== "running") return;
    if (!cmd.id || !this.send({ type: cmd.log ? "stop_log" : "cancel", session_id: cmd.id })) {
      void this.disconnect("Остановка через закрытие сессии");
      return;
    }
    if (cmd.log) this.finish();
    else this.setPhase("cancelling");
  }

  pageHide() {
    if (this.lease) releaseOnPageHide(this.device, this.lease);
    this.lease = undefined;
    void this.disconnect();
  }
  disconnect(problem = "") {
    if (this.phase === "offline" || this.phase === "closing") return this.closing;
    ++this.generation;
    clearTimeout(this.timer);
    if (this.command?.id && this.phase === "running")
      this.send({ type: this.command.log ? "stop_log" : "cancel", session_id: this.command.id });
    this.command = undefined;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = null;
      ws.close();
    }
    this.problem = problem;
    this.setPhase("closing");
    this.closing = this.lifecycle.stopSession().finally(() => this.setPhase("offline"));
    return this.closing;
  }
}
