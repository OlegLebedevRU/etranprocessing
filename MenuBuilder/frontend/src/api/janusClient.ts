interface JanusTarget {
  wsUrl: string;
  mountpointId: number;
  pin?: string;
}

export interface JanusClientOptions {
  iceServers?: RTCIceServer[];
  onRemoteTrack: (stream: MediaStream) => void;
  onIceFailed?: (restart: () => Promise<void>) => void;
  onStatusChange?: (status: string) => void;
  onError?: (error: Error | string) => void;
}

interface PendingTx {
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  timer: any;
}

export interface VideoReceiveStats {
  id?: string;
  framesDropped?: number;
  totalDecodeTime?: number;
  jitterBufferDelay?: number;
  jitterBufferEmittedCount?: number;
  totalProcessingDelay?: number;
  decoderImplementation?: string;
  framesDecoded: number;
  framesReceived?: number;
  timestamp: number;
  packetsLost?: number;
  packetsReceived?: number;
  ssrc?: number;
  sourceRtpTimestamp?: number;
  sourceTimestamp?: number;
  bytesReceived?: number;
  codec?: string;
  nackCount?: number;
  pliCount?: number;
  firCount?: number;
  freezeCount?: number;
  totalFreezesDuration?: number;
  jitter?: number;
  rttMs?: number;
}

export type JanusSnapshot = { viewers?: number; videoAgeMs?: number };
const nonnegative = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined;

export class JanusStreamingClient {
  private wsUrl?: string;
  private started = false;
  private mountpoint?: number;

  async streamInfo(): Promise<JanusSnapshot | undefined> {
    const id = this.mountpoint, pc = this.pc;
    if (!id || !pc || pc.connectionState !== "connected" || this.isDestroyed) return;
    const result = await this.sendTransaction({
      janus: "message", session_id: this.sessionId, handle_id: this.handleId,
      body: { request: "info", id },
    }, 2000).catch(() => null);
    const info = result?.plugindata?.data?.info;
    if (this.isDestroyed || this.pc !== pc || pc.connectionState !== "connected"
      || this.mountpoint !== id || info?.id !== id) return;
    const video = Array.isArray(info.media) ? info.media.find((m: { type?: string }) => m?.type === "video") : undefined;
    return { viewers: nonnegative(info.viewers), videoAgeMs: nonnegative(video?.age_ms ?? info.video_age_ms) };
  }

  // Local relief requires a fresh check, never the diagnostic snapshot.
  async singleViewer(): Promise<boolean> {
    return (await this.streamInfo())?.viewers === 1;
  }
  private iceServers: RTCIceServer[];
  private onRemoteTrack!: JanusClientOptions['onRemoteTrack'];
  private onIceFailed?: JanusClientOptions["onIceFailed"];
  private onStatusChange?: (status: string) => void;
  private onError?: (error: Error | string) => void;

  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private sessionId: number | null = null;
  private handleId: number | null = null;
  private keepaliveTimer: any = null;
  private pendingTransactions = new Map<string, PendingTx>();
  private isDestroyed = false;
  private cancelOpening?: () => void;

  constructor(options: JanusClientOptions) {
    this.iceServers = [{ urls: "stun:stun.cloudflare.com:3478" }, ...(options.iceServers ?? [])];
    this.setCallbacks(options);
  }

  setCallbacks(options: Omit<JanusClientOptions, "iceServers">) {
    this.onRemoteTrack = options.onRemoteTrack;
    this.onIceFailed = options.onIceFailed;
    this.onStatusChange = options.onStatusChange;
    this.onError = options.onError;
  }

  private randomTx(): string {
    return Math.random().toString(36).substring(2, 12);
  }

  private send(msg: any): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private sendTransaction(msg: any, timeoutMs = 10000): Promise<any> {
    const tx = this.randomTx();
    msg.transaction = tx;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingTransactions.has(tx)) {
          this.pendingTransactions.delete(tx);
          reject(new Error(`Janus transaction timeout for ${msg.janus || "msg"}`));
        }
      }, timeoutMs);

      this.pendingTransactions.set(tx, { resolve, reject, timer });
      this.send(msg);
    });
  }

  private async handleJsepOffer(jsep: RTCSessionDescriptionInit): Promise<void> {
    if (!this.pc || this.isDestroyed || !this.sessionId || !this.handleId) return;

    const pc = this.pc;
    try {
      await pc.setRemoteDescription(new RTCSessionDescription(jsep));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (this.pc !== pc) return;

      this.send({
        janus: "message",
        session_id: this.sessionId,
        handle_id: this.handleId,
        transaction: this.randomTx(),
        body: { request: "start" },
        jsep: {
          type: answer.type,
          sdp: answer.sdp,
        },
      });
      this.onStatusChange?.("streaming");
    } catch (err: any) {
      if (this.pc === pc) this.onError?.(err?.message || "Ошибка обработки SDP offer от Janus");
    }
  }

  private handleMessage(data: any): void {
    if (this.isDestroyed) return;

    const janusType = data?.janus;

    // Direct transaction responses
    const tx = data?.transaction;
    if (tx && this.pendingTransactions.has(tx)) {
      if (janusType === "ack") {
        // Ack received, await subsequent event/success for this transaction
        return;
      }
      const pending = this.pendingTransactions.get(tx)!;
      clearTimeout(pending.timer);
      this.pendingTransactions.delete(tx);

      if (janusType === "error") {
        const errDetail = data?.error?.reason || "Janus error";
        pending.reject(new Error(errDetail));
        return;
      }

      if (data?.plugindata?.data?.error) {
        const errDetail = data.plugindata.data.error;
        pending.reject(new Error(errDetail));
        return;
      }

      pending.resolve(data);
    }

    // JSEP offer on streaming plugin
    if (data?.jsep && data.jsep.type === "offer") {
      this.handleJsepOffer(data.jsep);
      return;
    }

    if (janusType === "webrtcup") {
      this.onStatusChange?.("webrtcup");
    } else if (janusType === "media") {
      this.onStatusChange?.("media");
    } else if (janusType === "hangup") {
      this.onStatusChange?.("hangup");
    } else if (janusType === "error") {
      const reason = data?.error?.reason || "Janus event error";
      this.onError?.(reason);
    }
  }

  // Open transport only. Authorization, PIN and create belong to start().
  public prepare(wsUrl: string): Promise<void> {
    if (this.isDestroyed) return Promise.reject(new DOMException("Открытие плеера отменено", "AbortError"));
    if (this.started || this.cancelOpening) return Promise.reject(new Error("Janus client already in use"));
    if (this.ws?.readyState === WebSocket.OPEN && this.wsUrl === wsUrl) return Promise.resolve();
    if (this.ws) {
      this.ws.onclose = this.ws.onmessage = null;
      this.ws.close();
      this.ws = null;
    }
    this.wsUrl = wsUrl;
    const budgets = [1500, 2000, 4000];
    const began = performance.now();
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      let attempts = 0;
      const cancel = () => {
        clearTimeout(timer);
        this.cancelOpening = undefined;
        reject(new DOMException("Открытие плеера отменено", "AbortError"));
      };
      const connect = () => {
        attempts++;
        let ws: WebSocket;
        try {
          ws = new WebSocket(wsUrl, "janus-protocol");
        } catch (error) {
          this.cancelOpening = undefined;
          reject(error);
          return;
        }
        this.ws = ws;
        const failed = (delay: number) => {
          if (this.ws !== ws) return;
          clearTimeout(timer);
          ws.onopen = ws.onclose = ws.onerror = null;
          ws.close();
          this.ws = null;
          if (attempts < budgets.length) {
            timer = setTimeout(connect, delay);
          } else {
            this.cancelOpening = undefined;
            reject(new Error("Медиасервер Janus не подтвердил WebSocket-соединение после трёх попыток"));
          }
        };
        // Never replay create or watch. Spread retries across concurrent tabs.
        timer = setTimeout(() => failed(0), budgets[attempts - 1]);
        ws.onerror = ws.onclose = () => failed(200 + Math.random() * 300);
        ws.onopen = () => {
          if (this.ws !== ws) return;
          clearTimeout(timer);
          this.cancelOpening = undefined;
          performance.clearMeasures("l4media.janus.open");
          performance.measure("l4media.janus.open", { start: began, detail: { attempts } });
          ws.onerror = null;
          ws.onclose = () => {
            if (this.ws !== ws) return;
            if (this.started) this.dispose("disconnected");
            else this.ws = null; // An idle socket can close during camera admission.
          };
          ws.onmessage = (event) => {
            try {
              this.handleMessage(JSON.parse(event.data));
            } catch (error) {
              console.error("Janus JSON parse error:", error);
            }
          };
          resolve();
        };
      };
      this.cancelOpening = () => {
        if (this.ws) {
          this.ws.onopen = this.ws.onclose = this.ws.onerror = null;
          this.ws.close();
          this.ws = null;
        }
        cancel();
      };
      connect();
    });
  }

  public async start({ wsUrl, mountpointId, pin }: JanusTarget): Promise<void> {
    this.onStatusChange?.("connecting");
    await this.prepare(wsUrl);
    if (this.started) throw new Error("Janus client already in use");
    if (this.isDestroyed) throw new DOMException("Открытие плеера отменено", "AbortError");

    if (this.ws?.readyState !== WebSocket.OPEN) throw new Error("Соединение с Janus закрыто");
    this.started = true;
    // 1. Create Session
    const createResp = await this.sendTransaction({ janus: "create" });
    if (this.isDestroyed) throw new DOMException("Открытие плеера отменено", "AbortError");
    this.sessionId = createResp?.data?.id;
    if (!this.sessionId) {
      throw new Error("Не удалось получить session_id от Janus");
    }

    // Start keepalive every 25s
    this.keepaliveTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.sessionId) {
        this.send({
          janus: "keepalive",
          session_id: this.sessionId,
          transaction: this.randomTx(),
        });
      }
    }, 25000);

    // 2. Attach Streaming Plugin
    const attachResp = await this.sendTransaction({
      janus: "attach",
      session_id: this.sessionId,
      plugin: "janus.plugin.streaming",
    });
    if (this.isDestroyed) throw new DOMException("Открытие плеера отменено", "AbortError");
    this.handleId = attachResp?.data?.id;
    if (!this.handleId) {
      throw new Error("Не удалось подключить плагин streaming в Janus");
    }

    // 3. Setup RTCPeerConnection
    this.pc = new RTCPeerConnection({
      iceServers: this.iceServers,
    });

    this.pc.onicecandidate = (event) => {
      if (!this.sessionId || !this.handleId || this.isDestroyed) return;
      if (event.candidate) {
        this.send({
          janus: "trickle",
          session_id: this.sessionId,
          handle_id: this.handleId,
          transaction: this.randomTx(),
          candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate,
        });
      } else {
        this.send({
          janus: "trickle",
          session_id: this.sessionId,
          handle_id: this.handleId,
          transaction: this.randomTx(),
          candidate: { completed: true },
        });
      }
    };

    this.pc.ontrack = (event) => {
      if (this.pc !== event.target) return;
      if (event.streams && event.streams[0]) {
        this.onRemoteTrack(event.streams[0]);
      } else {
        this.onRemoteTrack(new MediaStream([event.track]));
      }
    };

    // 4. Request "watch" mountpoint
    this.mountpoint = mountpointId;
    const watchBody: Record<string, any> = {
      request: "watch",
      id: mountpointId,
    };
    if (pin) {
      watchBody.pin = pin;
    }
    const watch = (restart: boolean) => this.sendTransaction({
      janus: "message",
      session_id: this.sessionId,
      handle_id: this.handleId,
      body: restart ? { ...watchBody, restart: true } : watchBody,
    });
    const pc = this.pc;
    await watch(false);
    if (!this.onIceFailed || this.pc !== pc) return;
    // Keep the original authenticated handle. Streaming answers watch/restart
    // with an offer handled by the same JSEP path as the initial watch.
    let failed = false;
    const observe = () => {
      if (this.pc !== pc || this.isDestroyed) return;
      if (pc.connectionState === "connected" && (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed")) failed = false;
      if (failed || (pc.iceConnectionState !== "failed" && pc.connectionState !== "failed")) return;
      failed = true;
      this.onIceFailed?.(async () => {
        if (this.pc !== pc || this.isDestroyed) return;
        const reply = await watch(true);
        if (reply?.jsep?.type !== "offer") throw new Error("Missing ICE restart offer");
      });
    };
    pc.oniceconnectionstatechange = pc.onconnectionstatechange = observe;
    observe();
  }

  public async getVideoReceiveStats(): Promise<VideoReceiveStats | null> {
    const pc = this.pc;
    if (!pc || this.isDestroyed) return null;
    const reports = await pc.getStats();
    if (this.pc !== pc || this.isDestroyed) return null;
    let video: VideoReceiveStats | null = null;
    reports.forEach((report) => {
      const inbound = report as RTCInboundRtpStreamStats & {
        kind?: string;
        mediaType?: string;
        framesDecoded?: number;
        framesReceived?: number;
        packetsLost?: number;
        packetsReceived?: number;
        ssrc?: number;
        bytesReceived?: number;
        codecId?: string;
      };
      if (
        inbound.type === "inbound-rtp" &&
        (inbound.kind === "video" || inbound.mediaType === "video") &&
        (typeof inbound.framesDecoded === "number" || typeof inbound.framesReceived === "number")
      ) {
        const source = this.pc?.getReceivers().filter(receiver => receiver.track.kind === "video")
          .flatMap(receiver => receiver.getSynchronizationSources?.() ?? [])
          .find(source => source.source === inbound.ssrc);
        const pairId = inbound.transportId && reports.get(inbound.transportId)?.selectedCandidatePairId;
        const rtt = nonnegative(pairId && reports.get(pairId)?.currentRoundTripTime);
        video = { id: inbound.id, framesDropped: inbound.framesDropped, totalDecodeTime: inbound.totalDecodeTime,
          rttMs: rtt === undefined ? undefined : rtt * 1000,
          jitterBufferDelay: inbound.jitterBufferDelay, jitterBufferEmittedCount: inbound.jitterBufferEmittedCount,
          totalProcessingDelay: inbound.totalProcessingDelay, decoderImplementation: inbound.decoderImplementation,
          framesDecoded: inbound.framesDecoded ?? 0, framesReceived: inbound.framesReceived, timestamp: inbound.timestamp,
          packetsLost: inbound.packetsLost, packetsReceived: inbound.packetsReceived,
          nackCount: inbound.nackCount, pliCount: inbound.pliCount, firCount: inbound.firCount,
          freezeCount: inbound.freezeCount, totalFreezesDuration: inbound.totalFreezesDuration,
          jitter: inbound.jitter,
          ssrc: inbound.ssrc, sourceRtpTimestamp: source?.rtpTimestamp, sourceTimestamp: source?.timestamp,
          bytesReceived: inbound.bytesReceived, codec: inbound.codecId ? reports.get(inbound.codecId)?.mimeType : undefined };
      }
    });
    return video;
  }

  public async stop(): Promise<void> {
    this.dispose("stopped");
  }

  private dispose(status: "stopped" | "disconnected"): void {
    if (this.isDestroyed) return;
    this.isDestroyed = true;
    this.cancelOpening?.();

    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }

    for (const [, pending] of this.pendingTransactions) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Janus client stopped"));
    }
    this.pendingTransactions.clear();

    if (this.pc) {
      this.pc.oniceconnectionstatechange = this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }

    // The dedicated Janus WebSocket owns this session. Closing it releases
    // all handles, even if the publisher has already removed the mountpoint.
    if (this.ws) {
      this.ws.onclose = this.ws.onmessage = null;
      this.ws.close();
      this.ws = null;
    }

    this.sessionId = null;
    this.handleId = null;
    this.onStatusChange?.(status);
  }
}
