import { trackPcSession } from "./pcSessions";

/**
 * Session Lifecycle and Generation Coordinator for MenuBuilder Video Surveillance.
 *
 * Implements single-owner lease lifecycle, generation/epoch tracking to prevent
 * late-callback race conditions, non-overlapping HTTP keepalives, and fail-closed
 * input validation.
 */

export function renewalSchedule(keepaliveSec: number, channel: "camera" | "desktop" | undefined, deviceId: number) {
  if (!Number.isFinite(keepaliveSec) || keepaliveSec <= 0) return { keepaliveIntervalMs: 5000 };
  if (!channel || keepaliveSec < 15) return { keepaliveIntervalMs: Math.min(keepaliveSec * 500, 5000) };

  // Stagger paired 60 s leases by 1 s so a terminal never renews both at once.
  // Only the initial delay uses wall time (4 to <14 s). Retries and subsequent
  // ticks stay relative to completion and never catch up missed slots.
  const interval = 10000;
  const phase = (deviceId % 5) * 2000 + (channel === "desktop" ? 1000 : 0);
  const untilSlot = (phase + interval - Date.now() % interval) % interval;
  const firstRenewalMs = untilSlot < 4000 ? untilSlot + interval : untilSlot;
  return { keepaliveIntervalMs: interval, firstRenewalMs };
}

export interface SessionConfig {
  deviceId: number;
  leaseId: string;
  streamInstanceId: string;
  keepaliveIntervalMs?: number;
  firstRenewalMs?: number;
  publisherOwned?: boolean;
  pcSession?: boolean;
  qualityWriterKey?: string;
}

export interface SessionCallbacks {
  onKeepaliveRequest: (deviceId: number, leaseId: string, signal?: AbortSignal) => Promise<void>;
  onReleaseRequest: (deviceId: number, leaseId: string, publisherOwned?: boolean) => Promise<void>;
  onScopeChangeRequest?: (deviceId: number, scope: "stream", leaseId: string, stream: string) => Promise<void>;
  onSessionTerminated: (reason: string, details?: { code?: string; status?: number }) => void;
  onLeaseLost: (status: number, message: string) => void;
}

export interface StreamStateEvent {
  state?: string;
  reason?: string;
  stream_instance_id?: string;
  error?: { code?: string; codec?: string; current_stream_terminated?: boolean; auto_restart_allowed?: boolean };
}

export class SessionLifecycleCoordinator {
  private generation = 0;
  private currentSession: SessionConfig | null = null;
  private untrack?: () => void;
  private keepaliveTimer: ReturnType<typeof setTimeout> | null = null;
  private renewal: AbortController | null = null;
  private isTearingDown = false;
  private consecutiveFailures = 0;
  private readonly maxConsecutiveFailures = 3;
  private readonly defaultIntervalMs = 5000;

  constructor(private readonly callbacks: SessionCallbacks) {}

  /**
   * Current generation/epoch number. Incremented on each session start or stop.
   */
  public get currentGeneration(): number {
    return this.generation;
  }

  /**
   * Active session configuration, or null if no session is active.
   */
  public get session(): SessionConfig | null {
    return this.currentSession;
  }

  /**
   * Whether a session is currently active.
   */
  public get isActive(): boolean {
    return this.currentSession !== null && !this.isTearingDown;
  }

  /**
   * Start a new video surveillance session.
   * Invalidates any previous generation and starts scheduled keepalives.
   */
  public startSession(config: SessionConfig): number {
    // Invalidate prior epoch and cancel previous timer
    this.generation += 1;
    const epoch = this.generation;

    this.clearKeepaliveTimer();
    this.renewal?.abort();
    this.renewal = null;
    this.untrack?.();
    this.untrack = config.pcSession ? trackPcSession(() => {
      if (epoch !== this.generation) return;
      void this.stopSession("pilot_time");
      this.callbacks.onSessionTerminated("Бесплатное время закончилось", { code: "pilot_time_exhausted" });
    }) : undefined;
    this.currentSession = { ...config };
    this.isTearingDown = false;
    this.consecutiveFailures = 0;

    if (config.publisherOwned !== false) {
      this.scheduleNextKeepalive(epoch, config.firstRenewalMs);
    }
    return epoch;
  }

  /**
   * Safely stops the session, cancels timers, invalidates the generation,
   * and executes a single release request for the lease.
   */
  public async stopSession(reason = "normal"): Promise<void> {
    if (!this.currentSession && !this.renewal) {
      return;
    }

    // Invalidate generation immediately to drop any in-flight keepalive responses
    this.generation += 1;
    const epoch = this.generation;
    this.isTearingDown = true;
    this.clearKeepaliveTimer();
    this.renewal?.abort();
    this.renewal = null;

    const sessionToRelease = this.currentSession;
    this.currentSession = null;
    this.untrack?.();
    this.untrack = undefined;

    if (sessionToRelease) {
      try {
        if (sessionToRelease.publisherOwned === false) {
          await this.callbacks.onReleaseRequest(sessionToRelease.deviceId, sessionToRelease.leaseId, false);
        } else {
          await this.callbacks.onReleaseRequest(sessionToRelease.deviceId, sessionToRelease.leaseId);
        }
      } catch (err) {
        // Safe logging without credentials
        console.warn(`[SessionLifecycle gen=${this.generation}] Release request failed:`, err);
      }
    }

    if (epoch === this.generation) this.isTearingDown = false;
  }

  /**
   * Detaches input control (e.g. operator toggled control off) WITHOUT
   * destroying the underlying stream lease.
   */
  public async detachInput(): Promise<void> {
    if (!this.currentSession || this.isTearingDown || this.currentSession.publisherOwned === false) {
      return;
    }

    // If scope downgrade is supported by BFF, notify it
    if (this.callbacks.onScopeChangeRequest) {
      try {
        const { deviceId, leaseId, streamInstanceId } = this.currentSession;
        await this.callbacks.onScopeChangeRequest(deviceId, "stream", leaseId, streamInstanceId);
      } catch (err) {
        console.warn(`[SessionLifecycle gen=${this.generation}] Scope downgrade warning:`, err);
      }
    }
    // Note: this.currentSession remains intact and keepalive continues ticking!
  }

  /**
   * Handles incoming stream state event from either WebSocket or REST polling.
   * Returns true if event was processed, false if discarded (e.g. stale epoch).
   */
  public handleStreamStateEvent(event: StreamStateEvent): boolean {
    if (!this.currentSession || this.isTearingDown) {
      return false;
    }

    // Check epoch / stream_instance_id matching
    if (
      event.stream_instance_id &&
      this.currentSession.streamInstanceId &&
      event.stream_instance_id !== this.currentSession.streamInstanceId
    ) {
      // Discard event from a different/older stream instance
      return false;
    }

    const state = event.state?.toLowerCase();
    if (state === "stopped" || state === "failed") {
      const reason = event.error?.codec === "h265"
        ? `Поток H.265 остановлен; можно повторить запуск после проверки (${event.error.code || event.reason || state})`
        : event.reason || state;

      // Stop session immediately without waiting for HTTP keepalive 404
      void this.stopSession(`terminal_${state}`);
      this.callbacks.onSessionTerminated(reason, {
        code: state,
      });
      return true;
    }

    return true;
  }

  private clearKeepaliveTimer(): void {
    if (this.keepaliveTimer) {
      clearTimeout(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private scheduleNextKeepalive(epoch: number, overrideMs?: number): void {
    this.clearKeepaliveTimer();
    if (epoch !== this.generation || this.isTearingDown || !this.currentSession) {
      return;
    }

    const delayMs = overrideMs ?? this.currentSession.keepaliveIntervalMs ?? this.defaultIntervalMs;
    this.keepaliveTimer = setTimeout(() => void this.executeKeepaliveTick(epoch), delayMs);
  }

  private async executeKeepaliveTick(epoch: number): Promise<void> {
    if (epoch !== this.generation || this.isTearingDown || !this.currentSession || this.renewal) {
      return;
    }

    const { deviceId, leaseId } = this.currentSession;
    const controller = new AbortController();
    this.renewal = controller;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    try {
      // Bound the entire operation, including an auth-refresh queue. The aborted
      // signal also prevents a queued Axios retry from sending an obsolete renew.
      await Promise.race([
        this.callbacks.onKeepaliveRequest(deviceId, leaseId, controller.signal),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => {
            controller.abort();
            reject(new Error("Lease renewal timed out"));
          }, 8000);
        }),
      ]);

      // Verify epoch hasn't changed during the async request
      if (epoch !== this.generation || this.isTearingDown || !this.currentSession) {
        return;
      }

      this.consecutiveFailures = 0;
      this.scheduleNextKeepalive(epoch);
    } catch (error: any) {
      // Check generation again: if session was stopped or changed, ignore error completely
      if (epoch !== this.generation || this.isTearingDown || !this.currentSession) {
        return;
      }

      const status = error?.response?.status || error?.status;
      const detail =
        error?.response?.data?.detail ||
        error?.message ||
        "Lease expired or revoked upstream";

      if (status === 404 || status === 409 || status === 403) {
        // Fatal lease loss: single transition, cancel renewal, terminate session
        void this.stopSession(`lease_lost_${status}`);
        this.callbacks.onLeaseLost(status, typeof detail === "string" ? detail : `HTTP ${status}`);
        return;
      }

      // Transient error (e.g. timeout, 5xx): bounded retries
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
        void this.stopSession("lease_timeout");
        this.callbacks.onLeaseLost(
          status || 504,
          `Превышено время ожидания продления аренды (${this.consecutiveFailures} попыток)`
        );
      } else {
        // Retry sooner on transient error (e.g. 2s)
        this.scheduleNextKeepalive(epoch, 2000);
      }
    } finally {
      clearTimeout(deadline);
      if (this.renewal === controller) this.renewal = null;
    }
  }
}

/**
 * Strict fail-closed input permission evaluator.
 * Pointer and keyboard events MUST only be sent if all three criteria pass:
 * 1. Control is explicitly active.
 * 2. Mode is strictly "desktop" (NOT undefined, NOT camera, NOT unknown).
 * 3. Geometry is known and valid (> 0 dimensions).
 */
export function isInputPermitted(
  streamMode: string | undefined | null,
  isControlActive: boolean,
  geometryKnown: boolean
): boolean {
  if (!isControlActive) return false;
  if (!streamMode || streamMode !== "desktop") return false;
  if (!geometryKnown) return false;
  return true;
}
