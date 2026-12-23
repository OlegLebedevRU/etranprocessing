import { JanusStreamingClient } from "../api/janusClient";
import { prepareCameraPublisher } from "./cameraAdmission";
import { CameraAttempt } from "./cameraAttempt";
import { watchChanges } from "./portalChanges";
import { getDeviceInventory, getJanusWsUrl, getVideoWatchSnapshot, keepaliveControlLease } from "../api/video";
import { watchPortalView } from "./portalSocket";
import { SessionLifecycleCoordinator, type StreamStateEvent } from "./sessionLifecycle";
import { acquirePublisher, releaseOnPageHide, releasePublisher } from "./videoPublisher";
import { videoErrorMessage } from "./videoErrors";

export type WallPhase = "queued" | "connecting" | "waiting" | "live" | "quiet" | "closing" | "error";
type Notice = { type: string; kinds?: string[]; stream?: StreamStateEvent };

// Keep concurrent handshakes and keyframe requests bounded even when four sources are selected together.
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

export function wallError(err: unknown, camera = false) {
  const { status, data } = (err as { response?: { status?: number; data?: { detail?: { code?: string } } } })?.response ?? {};
  if (status === 403 || status === 401) return camera ? "Нет доступа к камере" : "Нет доступа к экрану";
  const reason = videoErrorMessage(data?.detail?.code);
  if (reason) return reason;
  if (status === 409) return camera ? "Камера занята другой сессией" : "Экран занят другой сессией";
  return camera ? "Проверьте подключение и настройки камеры" : "Не удалось подключиться к экрану";
}

export class WallStream {
  private lease?: string;
  private readonly attempt = new CameraAttempt(null);
  private get camera() { return this.source === "camera:cam:ip000001"; }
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
  private retried = false;
  private readonly client = new JanusStreamingClient({
    onRemoteTrack: stream => {
      if (this.ended) return;
      this.media = stream;
      this.attach(this.video);
    },
    onError: () => this.fail("Ошибка медиасервера"),
    onIceFailed: restart => {
      if (this.ended) return;
      if (this.retried) return this.fail("Не удалось восстановить видео");
      this.retried = true;
      clearTimeout(this.timer);
      this.phase = "waiting";
      this.notify("waiting", "Восстанавливаем соединение…");
      this.timer = setTimeout(() => this.fail("Нет кадра после переподключения"), 20_000);
      void restart().catch(() => this.fail("Не удалось восстановить видео"));
    },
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
    private notify: (phase: WallPhase, error?: string) => void, private org?: number) {}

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
    const url = getJanusWsUrl("/janus-ws");
    let ticket: string | undefined;
    if (this.camera) {
      const inventory = await this.attempt.wait(getDeviceInventory(this.device, false));
      if (!inventory.cameras?.some(c => (c.id || c.camera_id) === "cam:ip000001"))
        throw new Error("Missing native camera");
      const off = watchChanges(this.org, this.device);
      try {
        ticket = await prepareCameraPublisher(this.device, this.attempt, this.client, url, "auto", "low",
          stage => { if (!this.ended) this.notify("connecting", stage); });
        if (!ticket) throw new Error("Missing camera ticket");
      } finally { off(); }
    } else await this.client.prepare(url);
    if (this.ended) return;
    const publisher = await acquirePublisher(this.device, this.source, this.camera);
    this.lease = publisher.id;
    if (this.ended) return;
    const { session, target } = await publisher.start("low", "auto", ticket);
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
        const snapshot = await getVideoWatchSnapshot(this.device, false, this.camera ? "camera" : "desktop").catch(() => null);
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
    }, refresh, () => this.fail("Доступ к трансляции прекращён"));
    this.update("waiting");
    await this.client.start(target);
  }

  start = async () => {
    if (this.ended || this.opening) return;
    this.update("connecting");
    const ready = new Promise<void>(resolve => { this.done = resolve; });
    const seconds = this.camera ? 120 : 45;
    this.timer = setTimeout(() => this.fail(`Нет первого кадра за ${seconds} с`), seconds * 1000);
    this.opening = this.open().catch(err => this.fail(wallError(err, this.camera)));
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
      this.attempt.cancel();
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
