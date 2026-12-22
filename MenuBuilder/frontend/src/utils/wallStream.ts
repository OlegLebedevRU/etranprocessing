import { JanusStreamingClient } from "../api/janusClient";
import { getJanusWsUrl, getVideoWatchSnapshot, keepaliveControlLease } from "../api/video";
import { watchPortalView } from "./portalSocket";
import { SessionLifecycleCoordinator, type StreamStateEvent } from "./sessionLifecycle";
import { acquirePublisher, releaseOnPageHide, releasePublisher } from "./videoPublisher";
import { videoErrorMessage } from "./videoErrors";

export type WallPhase = "queued" | "connecting" | "waiting" | "live" | "quiet" | "closing" | "error";
type Notice = { type: string; kinds?: string[]; stream?: StreamStateEvent };

// Keep concurrent handshakes and keyframe requests bounded even when four PCs are selected together.
export class StartQueue {
  private available = 2;
  private waiting: (() => void)[] = [];

  async enqueue(start: () => Promise<void>) {
    if (this.available) this.available--;
    else await new Promise<void>(resolve => this.waiting.push(resolve));
    try {
      await start();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.available++;
    }
  }
}

export function wallError(err: unknown) {
  const { status, data } = (err as { response?: { status?: number; data?: { detail?: { code?: string } } } })?.response ?? {};
  if (status === 409) return "Экран занят другой сессией";
  if (status === 403 || status === 401) return "Нет доступа к экрану";
  return videoErrorMessage(data?.detail?.code) || "Не удалось подключиться к экрану";
}

export class WallStream {
  private lease?: string;
  private opening?: Promise<void>;
  private closing?: Promise<void>;
  private releasing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private unwatch?: () => void;
  private video: HTMLVideoElement | null = null;
  private media?: MediaStream;
  private done?: () => void;
  private phase: WallPhase = "queued";
  private ended = false;
  private readonly client = new JanusStreamingClient({
    onRemoteTrack: stream => {
      if (this.ended) return;
      this.media = stream;
      this.attach(this.video);
    },
    onError: () => this.fail("Ошибка медиасервера"),
    onStatusChange: status => {
      if (status === "hangup" || status === "disconnected") this.fail("Соединение прервано");
    },
  });
  private readonly coordinator = new SessionLifecycleCoordinator({
    onKeepaliveRequest: keepaliveControlLease,
    onReleaseRequest: () => this.release(),
    onSessionTerminated: () => this.fail("Трансляция завершена"),
    onLeaseLost: () => this.fail("Истекло время подключения"),
  });

  constructor(readonly device: number, readonly source: string,
    private notify: (phase: WallPhase, error?: string) => void) {}

  attach = (video: HTMLVideoElement | null) => {
    this.video = video;
    if (video && this.media && !this.ended && video.srcObject !== this.media) {
      video.srcObject = this.media;
      void video.play().catch(() => { if (this.video === video) this.fail("Браузер остановил видео"); });
    }
  };

  private update(phase: WallPhase) {
    if (this.ended || phase === this.phase) return;
    this.phase = phase;
    this.notify(phase);
  }

  private async open() {
    await this.client.prepare(getJanusWsUrl("/janus-ws"));
    if (this.ended) return;
    const publisher = await acquirePublisher(this.device, this.source);
    this.lease = publisher.id;
    if (this.ended) return;
    const { session, target } = await publisher.start("low", "auto");
    if (this.ended) return;
    if (!session.streamInstanceId) throw new Error("Missing stream epoch");
    this.coordinator.startSession(session);
    const accept = (event?: StreamStateEvent | null) => {
      if (!this.ended && event?.stream_instance_id === session.streamInstanceId)
        this.coordinator.handleStreamStateEvent(event);
    };
    let reading = false, dirty = false;
    const refresh = async () => {
      if (reading) { dirty = true; return; }
      reading = true;
      do {
        dirty = false;
        const snapshot = await getVideoWatchSnapshot(this.device, false, "desktop").catch(() => null);
        accept(snapshot?.stream);
      } while (!this.ended && dirty);
      reading = false;
    };
    this.unwatch = watchPortalView<Notice>({ channel: "watch", device: this.device }, notice => {
      if (notice.type === "invalidate" && notice.stream?.stream_instance_id) {
        if (notice.stream.stream_instance_id !== session.streamInstanceId) return;
        accept(notice.stream);
      }
      if (!this.ended && (notice.type === "invalidate" || notice.kinds?.some(k => k === "stream" || k === "sync")))
        void refresh();
    }, refresh, () => this.fail("Доступ к экрану прекращён"));
    this.update("waiting");
    await this.client.start(target);
  }

  start = async () => {
    if (this.ended || this.opening) return;
    this.update("connecting");
    const ready = new Promise<void>(resolve => { this.done = resolve; });
    this.timer = setTimeout(() => this.fail("Нет первого кадра за 45 секунд"), 45_000);
    this.opening = this.open().catch(err => this.fail(wallError(err)));
    await ready;
  };

  frame = () => {
    if (this.ended || !this.media) return;
    clearTimeout(this.timer);
    this.done?.();
    this.update("live");
    this.timer = setTimeout(() => this.update("quiet"), 5000);
  };

  private release() {
    if (this.lease) this.releasing ??= releasePublisher(this.device, this.lease);
    return this.releasing ?? Promise.resolve();
  }

  pageHide() {
    if (this.lease && !this.releasing) releaseOnPageHide(this.device, this.lease);
    this.fail("Просмотр приостановлен");
  }

  private fail(error: string) {
    if (!this.ended) void this.close().then(() => this.notify("error", error));
  }

  close() {
    if (!this.closing) {
      this.ended = true;
      this.done?.();
      this.notify("closing");
      clearTimeout(this.timer);
      this.unwatch?.();
      if (this.video) this.video.srcObject = null;
      this.media = undefined;
      void this.client.stop();
      // A late lease or a START still in flight must settle before its matching STOP.
      this.closing = Promise.resolve(this.opening).then(async () => {
        await this.coordinator.stopSession();
        await this.release();
      });
    }
    return this.closing;
  }
}
