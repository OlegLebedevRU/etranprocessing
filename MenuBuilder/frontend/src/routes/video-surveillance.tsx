import { VideoReceiveMonitor } from "../utils/videoReceive";
import { openPortalChannel, type PortalChannel } from "../utils/portalSocket";
import { publishChange, publishQuality } from "../utils/portalChanges";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { linkedDevice } from "../utils/deviceSelection";
import {
  Alert,
  Tree,
  Spin,
  Grid,
  message,
} from "antd";
import { AppstoreOutlined, DesktopOutlined, MenuFoldOutlined, MenuUnfoldOutlined, SearchOutlined, PlayCircleOutlined, VideoCameraOutlined } from "@ant-design/icons";
import { WallStream } from "../utils/wallStream";
import { VideoWall, type WallEntry } from "../components/video/VideoWall";
import { acquirePublisher, janusTarget, releaseOnPageHide, releasePublisher } from "../utils/videoPublisher";
import type { DeviceListItem } from "../api/devices";
import { loadDeviceDirectory } from "../api/deviceDirectory";
import {
  CameraSource,
  CodecPolicy,
  changeControlScope,
  ClickResult,
  createVideoSession,
  DeviceInventory,
  DisplaySource,
  getDeviceInventory,
  getVideoWatchSnapshot,
  getJanusWsUrl,
  keepaliveControlLease,
  StreamPresenceInfo,
} from "../api/video";
import { SessionLifecycleCoordinator } from "../utils/sessionLifecycle";
import { JanusStreamingClient } from "../api/janusClient";
import { useSession } from "../session/SessionContext";
import { useRemoteControl } from "../hooks/useRemoteControl";
import { useDesktopQuality } from "../hooks/useDesktopQuality";
import { StreamQualityDetails } from "../components/video/StreamQualityDetails";
import { hasPermission, PERMISSION_VIDEO_VIEW } from "../utils/permissions";

// Новые переработанные UX/UI компоненты
import { MediaPicker } from "../components/video/MediaPicker";
import { getCameraName, getDisplayName } from "../components/video/SourceSelector";
import { VideoToolbar } from "../components/video/VideoToolbar";
import { VideoPlayerScreen } from "../components/video/VideoPlayerScreen";
import type { StreamStage } from "../components/video/StreamControls";
import RefusalReasonCard from "../components/RefusalReasonCard";
import { CameraSettings } from "../components/video/CameraSettings";
import { CameraAttempt } from "../utils/cameraAttempt";
import { prepareCameraPublisher } from "../utils/cameraAdmission";
import { isVideoSessionConflict, videoErrorMessage } from "../utils/videoErrors";



/**
 * Преобразование ошибок терминала и бэкенда в понятные сообщения на русском языке
 */
function formatVideoError(err: any): { title: string; message: string; code: string } {
  const detail = err?.response?.data?.detail;
  const status = err?.response?.status;
  const raw = typeof detail === "string" ? detail : (detail?.message || err?.message || "");

  const cameraErrors: Record<string, string> = {
    camera_runtime_disabled: "Новый режим камеры ещё не включён на сервере.",
    camera_runtime_not_configured: "Сервер камеры ещё не настроен для нового режима.",
    camera_physical_binding_unverified: "Сведения о камере устарели или её подключение к port-2 не подтверждено. Обновите поиск камеры.",
    camera_native_auto_not_negotiated: "Режим Native Auto пока не согласован между камерой и сервером.",
    camera_not_enrolled: "Терминал ещё не подтвердил подключение камеры. Проверьте обновление терминала.",
    camera_preparation_expired: "Время подготовки камеры истекло. Проверьте её состояние перед новым запуском.",
    camera_readiness_unconfirmed: "Готовность камеры не подтверждена. Автоматический повтор отключён.",
    camera_admission_unconfirmed: "Ответ терминала не получен. Проверьте состояние перед новым запуском.",
    camera_actual_format_unsupported: "Текущий формат камеры не поддерживается. Проверьте настройки камеры.",
  };
  if (typeof detail === "object" && detail?.code) {
    return {
      title: "Сессия отклонена",
      message: videoErrorMessage(detail.code) || cameraErrors[detail.code] || detail.message || raw,
      code: detail.code,
    };
  }

  if (status === 403) {
    return {
      title: "Доступ ограничен",
      message: raw || "У вас нет прав для просмотра или управления видеотрансляцией на данном терминале.",
      code: "permission_denied",
    };
  }
  if (status === 404) {
    return {
      title: "Терминал не найден",
      message: "Устройство не найдено или удалено из реестра.",
      code: "terminal_not_found",
    };
  }
  if (
    isVideoSessionConflict(raw)
  ) {
    return {
      title: "Терминал занят",
      message:
        raw ||
        "Терминал уже находится под управлением другого пользователя или занят другой сессией.",
      code: "session_busy",
    };
  }
  if (raw.startsWith("camera_")) {
    return {
      title: "Камера пока не готова",
      message: videoErrorMessage(raw) || cameraErrors[raw] || "Не удалось подтвердить готовность камеры. Обновите её состояние перед повторным запуском.",
      code: raw,
    };
  }
  if (raw.includes("offline") || raw.includes("Device is offline")) {
    return {
      title: "Терминал не в сети",
      message: "Терминал не на связи (offline). Проверьте питание и подключение к сети.",
      code: "offline",
    };
  }
  if (raw.includes("source_unavailable") || raw.includes("source")) {
    return {
      title: "Источник недоступен",
      message: "Выбранный экран или камера недоступны на терминале. Выберите другой источник.",
      code: "source_unavailable",
    };
  }
  if (raw.includes("ffmpeg_missing")) {
    return {
      title: "Компонент не найден",
      message: "На терминале отсутствует утилита захвата видео ffmpeg.",
      code: "ffmpeg_missing",
    };
  }
  if (raw.includes("terminal_timeout") || raw.includes("timeout")) {
    return {
      title: "Таймаут соединения",
      message: "Терминал не ответил на команду запуска в установленное время.",
      code: "timeout",
    };
  }

  return {
    title: "Ошибка запуска трансляции",
    message: raw || "Не удалось запустить видеопоток. Повторите попытку через несколько секунд.",
    code: "start_failed",
  };
}


export default function VideoSurveillancePage({ cameraOnly = false }: { cameraOnly?: boolean }) {
  const { user } = useSession();
  return <TenantVideoSurveillancePage key={`${user?.org_id}:${user?.sub}:${user?.session_id}:${cameraOnly}`} cameraOnly={cameraOnly} />;
}

function TenantVideoSurveillancePage({ cameraOnly }: { cameraOnly: boolean }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user, loading: userLoading } = useSession();
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.md;

  const orgId = typeof user?.org_id === "number" ? user.org_id : 1;

  // Определение роли: Viewer vs Operator / Admin
  const isViewer = user?.role_id === 4 || user?.role === "viewer";
  const canView = hasPermission(user, PERMISSION_VIDEO_VIEW);
  const isOperator =
    !isViewer &&
    Boolean(
      user?.role_id === 1 ||
        user?.role_id === 2 ||
        user?.role_id === 3 ||
        user?.role_id === 5 ||
        user?.is_superuser ||
        user?.role === "superuser" ||
        user?.role === "admin"
    );

  // Список устройств и словарь адресов (device_id -> address)
  const [devices, setDevices] = useState<DeviceListItem[]>([]);
  const [terminalAddresses, setTerminalAddresses] = useState<Record<number, string>>({});
  const [terminalNames, setTerminalNames] = useState<Record<number, string>>({});
  const [loadingDevices, setLoadingDevices] = useState<boolean>(true);
  const selectedDevice = useMemo(() => linkedDevice(devices, searchParams) ?? null, [devices, searchParams]);
  const [cameraSettingsBusy, setCameraSettingsBusy] = useState(false);
  const pendingWall = useRef<WallEntry | null>(null);
  const inputLease = useRef<string | null>(null);
  const [pointerPaused, setPointerPaused] = useState(false);
  const [geometryKnown, setGeometryKnown] = useState(true);

  const [treeVisible, setTreeVisible] = useState(true);
  const [query, setQuery] = useState("");
  const [openedSource, setOpenedSource] = useState("");
  const [cameraCatalog, setCameraCatalog] = useState(!searchParams.has("device_id") && !searchParams.has("sn"));
  const pendingDesktop = useRef<{ device: number; source: string } | null>(null);
  const pendingCamera = useRef<number | null>(null);
  const [displayMode, setDisplayMode] = useState<"fit" | "native">("fit");
  const [freshFrames, setFreshFrames] = useState(false);
  const [videoResolution, setVideoResolution] = useState("");
  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const selectionPending = useRef(false);

  // Источники видео (дисплеи, камеры)
  const [inventory, setInventory] = useState<DeviceInventory | null>(null);
  const [loadingInventory, setLoadingInventory] = useState<boolean>(false);
  const [inventoryDeviceId, setInventoryDeviceId] = useState<number | null>(null);
  const [selectedSourceKey, setSelectedSourceKey] = useState<string>("");
  const [selectedProfile, setSelectedProfile] = useState<string>("low");
  const nativeStartReady = !loadingInventory
    && inventoryDeviceId === selectedDevice?.device_id
    && selectedSourceKey === "camera:cam:ip000001"
    && !!inventory?.cameras.some(camera => (camera.id || camera.camera_id) === "cam:ip000001");
  const [codecPolicy, setCodecPolicy] = useState<CodecPolicy>("auto");

  // Статус потока
  const [activeStream, setActiveStream] = useState<StreamPresenceInfo | null>(null);
  const [streamStage, setStreamStage] = useState<StreamStage>("idle");
  const terminalFailureRef = useRef(false);
  const startAttemptRef = useRef<CameraAttempt | null>(null);
  const playbackAttemptRef = useRef<CameraAttempt | null>(null);
  useEffect(() => () => {
    startAttemptRef.current?.cancel();
    playbackAttemptRef.current?.cancel();
  }, [selectedDevice?.device_id, selectedSourceKey, selectedProfile, codecPolicy]);
  const [bannerError, setBannerError] = useState<{
    code: string;
    message: string;
  } | null>(null);
  const [refusalNotice, setRefusalNotice] = useState<string | null>(null);

  // Медиаплеер и WebRTC сессия
  const [isSessionActive, setIsSessionActive] = useState<boolean>(false);
  const [adaptiveQuality, setAdaptiveQuality] = useState(true);
  const [statusText, setStatusText] = useState<string>("Не запущена");
  const [activeLeaseId, setActiveLeaseId] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const janusClientRef = useRef<JanusStreamingClient | null>(null);
  const leaseRef = useRef<{ id: string; deviceId: number } | null>(null);

  // Загрузка терминалов и их адресов
  const directoryRequest = useRef<AbortController | null>(null);
  const loadDevices = useCallback(async () => {
    directoryRequest.current?.abort();
    const controller = new AbortController();
    directoryRequest.current = controller;
    setLoadingDevices(true);
    try {
      const { devices, settings } = await loadDeviceDirectory(
        orgId, cameraOnly ? "camera" : "desktop", controller.signal,
      );
      if (controller.signal.aborted) return;
      const addresses: Record<number, string> = {};
      const names: Record<number, string> = {};
      for (const device of devices) {
        const terminal = settings.get(device.device_id);
        names[device.device_id] = terminal?.note || "";
        addresses[device.device_id] = terminal?.address ||
          device.tags.find(t => ["address", "location", "addr"].includes(t.tag))?.value || "";
      }
      setTerminalAddresses(addresses);
      setTerminalNames(names);
      setDevices(devices);
    } catch (err: any) {
      if (!controller.signal.aborted) message.error(err?.message || "Ошибка загрузки списка терминалов");
    } finally {
      if (!controller.signal.aborted) setLoadingDevices(false);
    }
  }, [orgId, cameraOnly]);

  useEffect(() => {
    if (!userLoading) void loadDevices();
    return () => directoryRequest.current?.abort();
  }, [loadDevices, userLoading]);

  // Обработчики кликов удалённого управления
  const handleClickResult = useCallback((res: ClickResult) => {
    // Компактный статус отображается в панели RemoteControlPanel; не показываем success-toast на каждый клик
    if (res.result === "unconfirmed") {
      message.warning(res.message || "Результат ввода не подтвержден. Проверьте изображение перед повторным действием.");
    }
  }, []);

  const handleErrorMessage = useCallback((msg: string) => {
    message.error(msg);
  }, []);


  const clearPlayer = useCallback(() => {
    const client = janusClientRef.current;
    janusClientRef.current = null;
    void client?.stop();
    if (videoRef.current) videoRef.current.srcObject = null;
    setIsSessionActive(false);
    setActiveStream(null);
    setActiveLeaseId(null);
    leaseRef.current = null;
    inputLease.current = null;
    setPointerPaused(false);
  }, []);

  // Координатор сессии управляет generation/эпохами, keepalive и событиями терминала
  const createCoordinator = () => new SessionLifecycleCoordinator({
      onKeepaliveRequest: async (deviceId, leaseId, signal) => {
        rcRef.current.inputHeartbeat(leaseId);
        await keepaliveControlLease(deviceId, leaseId, signal);
      },
      onReleaseRequest: releasePublisher,
      onScopeChangeRequest: async (deviceId, scope, leaseId, stream) => {
        const result = await changeControlScope(deviceId, scope, leaseId, stream);
        if (result.lease_id !== leaseId || result.scope !== scope) throw new Error("Unconfirmed scope");
        if (inputLease.current === leaseId) inputLease.current = null;
      },
      onSessionTerminated: (reason, details) => {
        terminalFailureRef.current = details?.code === "failed";
        if (terminalFailureRef.current) {
          setBannerError({ code: "stream_failed", message: `Поток остановлен: ${reason}. Повторный запуск выполняется вручную.` });
        }
        message.warning(`Трансляция остановлена терминалом: ${reason || "остановлена"}`);
        setStatusText(`Остановлена (${reason || "терминал"})`);
        setStreamStage(details?.code === "failed" ? "failed" : "idle");
        clearPlayer();
      },
      onLeaseLost: (statusCode, msg) => {
        message.error(`Аренда видеопотока завершена (${statusCode}): ${msg}. Сессия остановлена.`);
        setStatusText(`Сессия завершена (${statusCode})`);
        setStreamStage("failed");
        clearPlayer();
      },
    });
  const [coordinatorRef] = useState(() => ({ current: createCoordinator() }));

  const streamId = activeStream?.stream_instance_id;
  const monitor = useMemo(() => new VideoReceiveMonitor(), [streamId]);
  useEffect(() => {
    const client = janusClientRef.current;
    if (!isSessionActive || !streamId || !client) return;
    let lastGrowth = performance.now(), updateAt = 0;
    const unsubscribe = monitor.subscribe(({ window: w }) => {
      if (client !== janusClientRef.current) return;
      const now = performance.now();
      if (w?.fps) {
        lastGrowth = now;
        if (now >= updateAt) {
          setStatusText(`В эфире (${Math.round(w.fps)} кадр/сек)`);
          updateAt = now + 5000;
        }
      } else if (now - lastGrowth > 15000) {
        setStatusText("Ожидание изображения (кадры не поступают)");
        updateAt = 0;
      }
    });
    const stop = monitor.start(client, videoRef.current);
    return () => { unsubscribe(); stop(); };
  }, [monitor, streamId, isSessionActive]);
  const singleViewer = useCallback(async () => janusClientRef.current?.singleViewer() ?? false, []);
  const janusInfo = useCallback(async () => janusClientRef.current?.streamInfo(), []);
  const coordinatedSession = coordinatorRef.current.session;
  const runtimeQuality = useDesktopQuality(
    isSessionActive && (activeStream?.mode === "desktop" || activeStream?.descriptor?.source_type === "desktop" || cameraOnly)
      && activeStream?.stream_instance_id
      && selectedDevice ? {
        device: selectedDevice.device_id,
        lease: coordinatedSession?.leaseId ?? "",
        stream: activeStream.stream_instance_id,
        channel: cameraOnly ? "camera" : "desktop",
        writerKey: coordinatedSession?.qualityWriterKey,
        publisher: coordinatedSession?.publisherOwned !== false
          && (!cameraOnly || adaptiveQuality)
          && coordinatedSession?.streamInstanceId === activeStream.stream_instance_id
          && !!coordinatedSession?.leaseId,
      } : null, monitor, singleViewer, janusInfo);

  const rc = useRemoteControl({
    deviceId: selectedDevice?.device_id ?? null,
    isSessionActive,
    leaseId: activeLeaseId,
    streamMode: activeStream?.mode,
    streamInstanceId: activeStream?.stream_instance_id,
    onStreamState: (event) => {
      coordinatorRef.current.handleStreamStateEvent(event);
    },
    onLeaseLost: (reason) => {
      void coordinatorRef.current.stopSession(`lease_revoked_${reason}`);
    },
    onClickResult: handleClickResult,
    onErrorMessage: handleErrorMessage,
  });

  const rcRef = useRef(rc);
  rcRef.current = rc;

  // Остановка текущей медиасессии
  const stopSession = useCallback(async (reason = "normal") => {
    startAttemptRef.current?.cancel();
    playbackAttemptRef.current?.cancel();
    terminalFailureRef.current = false;
    // A lease can exist before stream_start registers the coordinator session.
    const pendingLease = leaseRef.current;
    leaseRef.current = null;
    const coordinatedLeaseId = coordinatorRef.current.session?.leaseId;
    await rcRef.current.disable("session_stopped");
    await coordinatorRef.current.stopSession(reason);
    if (pendingLease && pendingLease.id !== coordinatedLeaseId) {
      await releasePublisher(pendingLease.deviceId, pendingLease.id);
    }

    clearPlayer();
    setStatusText("Не запущена");
    setStreamStage("idle");
  }, [clearPlayer]);

  const stopSessionRef = useRef(stopSession);
  stopSessionRef.current = stopSession;

  // Загрузка инвентаря устройств и состояния стрима
  const inventoryGeneration = useRef(0);
  const fetchDeviceInfo = useCallback(
    async (deviceId: number, refresh = false) => {
      const currentGeneration = ++inventoryGeneration.current;
      setLoadingInventory(true);
      try {
        const [inv, snapshot] = await Promise.all([
          getDeviceInventory(deviceId, refresh).catch(async () => {
            if (refresh) {
              return getDeviceInventory(deviceId, false).catch(() => ({ displays: [], cameras: [] }));
            }
            return { displays: [], cameras: [] };
          }),
          getVideoWatchSnapshot(deviceId, Boolean(cameraOnly && startAttemptRef.current && !startAttemptRef.current.signal.aborted), cameraOnly ? "camera" : "desktop"),
        ]);

        if (currentGeneration !== inventoryGeneration.current) return;

        const displays: DisplaySource[] = (cameraOnly ? [] : inv?.displays || []).filter(
          (d: DisplaySource) => d.policy !== "denied"
        );
        const cameras: CameraSource[] = inv?.cameras || [];

        // Fallback если дисплей не вернулся, но агент сообщает screen
        if (!cameraOnly && !inv?.displays?.length && snapshot?.agent?.screen) {
          const sc = snapshot.agent.screen;
          const w = sc.virtual_width || 1920;
          const h = sc.virtual_height || 1080;
          displays.push({
            id: "0",
            name: "Основной экран",
            resolution: `${w}×${h}`,
            width: w,
            height: h,
            is_primary: true,
            primary: true,
            policy: "input",
          });
        }

        const normalizedInv: DeviceInventory = { displays, cameras };
        setInventory(normalizedInv);
        setInventoryDeviceId(deviceId);

        if (snapshot?.agent) {
          rcRef.current.setPresence(snapshot.agent);
        }

        const streamInfo = snapshot?.stream || null;
        setActiveStream(streamInfo);

        if (streamInfo?.state === "running") {
          setStreamStage("running");
        } else if (streamInfo?.state === "starting") {
          setStreamStage("starting");
        } else if (streamInfo?.state === "stopping") {
          setStreamStage("stopping");
        } else if (!terminalFailureRef.current) {
          setStreamStage("idle");
        }

        // Выбор источника по умолчанию
        if (cameraOnly) {
          setSelectedSourceKey("camera:cam:ip000001");
        } else if (streamInfo?.source_id && (streamInfo.mode === "desktop" || streamInfo.mode === "usb-camera")) {
          setSelectedSourceKey(`${streamInfo.mode}:${streamInfo.source_id}`);
        } else if (displays.length > 0) {
          const primary = displays.find((d: DisplaySource) => d.is_primary || d.primary) || displays[0];
          setSelectedSourceKey(current => displays.some((d, i) => current === `desktop:${d.id || d.desktop_id || i}`) || cameras.some((c, i) => current === `usb-camera:${c.id || c.camera_id || i}`) ? current : `desktop:${primary.id || primary.desktop_id || "0"}`);
        } else if (cameras.length > 0) {
          setSelectedSourceKey(`usb-camera:${cameras[0].id || cameras[0].camera_id || "0"}`);
        }
      } catch (err: any) {
        if (currentGeneration === inventoryGeneration.current) console.warn("Failed to fetch device inventory/state", err);
      } finally {
        if (currentGeneration === inventoryGeneration.current) setLoadingInventory(false);
      }
    },
    [cameraOnly]
  );

  useEffect(() => {
    terminalFailureRef.current = false;
    setInventory(null);
    setSelectedSourceKey("");
    if (selectedDevice && canView) void fetchDeviceInfo(selectedDevice.device_id);
    return () => { inventoryGeneration.current += 1; };
  }, [selectedDevice?.device_id, canView, fetchDeviceInfo]);

  useEffect(() => {
    if (!selectedDevice || cameraOnly || !canView || !selectedSourceKey || loadingInventory) return;
    let disposed = false;
    const source_id = selectedSourceKey.slice(selectedSourceKey.indexOf(":") + 1);
    void getDeviceInventory(selectedDevice.device_id, false, { source_id, profile_id: selectedProfile })
      .then((result) => {
        if (!disposed) setInventory((current) => current ? { ...current, video_codecs: result.video_codecs } : current);
      }).catch(() => {
        if (!disposed) setInventory((current) => current ? { ...current, video_codecs: undefined } : current);
      });
    return () => { disposed = true; };
  }, [selectedDevice?.device_id, selectedSourceKey, selectedProfile, cameraOnly, canView, loadingInventory]);

  // IoT watch is an invalidation feed. REST remains the authoritative snapshot.
  useEffect(() => {
    const deviceId = selectedDevice?.device_id;
    if (!deviceId || !canView) return;

    let disposed = false;
    let socket: PortalChannel | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshing = false;
    let refreshPending = false;
    let retryMs = 1000;
    let disconnectedAt = Date.now();
    let retryEnabled = true;

    const refresh = async () => {
      if (disposed) return;
      if (refreshing) {
        refreshPending = true;
        return;
      }
      refreshing = true;
      try {
        const snapshot = await getVideoWatchSnapshot(deviceId, Boolean(cameraOnly && startAttemptRef.current && !startAttemptRef.current.signal.aborted), cameraOnly ? "camera" : "desktop");
        if (disposed) return;
        if (!snapshot) throw new Error("Status endpoints unavailable");
        if (snapshot.agent) rcRef.current.setPresence(snapshot.agent);
        // A read-only watch snapshot must not erase the pre-lease admission UI.
        if (startAttemptRef.current && !startAttemptRef.current.signal.aborted) return;
        const stream = snapshot.stream;
        const activeSession = coordinatorRef.current.session;
        if (!activeSession && terminalFailureRef.current) return;
        if (
          stream &&
          activeSession &&
          stream.stream_instance_id &&
          stream.stream_instance_id !== activeSession.streamInstanceId
        ) return;
        if (stream) {
          coordinatorRef.current.handleStreamStateEvent(stream);
          setActiveStream(stream);
          if (!activeSession) {
            setStreamStage(
              stream.state === "running" || stream.state === "starting" || stream.state === "stopping"
                ? stream.state
                : "idle"
            );
          }
        } else if (!activeSession) {
          setActiveStream(null);
          setStreamStage("idle");
        }
      } catch (err) {
        if (!disposed) console.warn("Video watch snapshot refresh failed", err);
      } finally {
        refreshing = false;
        if (refreshPending && !disposed) {
          refreshPending = false;
          void refresh();
        }
      }
    };

    const connect = () => {
      if (disposed) return;
      socket = openPortalChannel({ channel: "watch", device: deviceId });
      socket.onopen = () => {
        retryMs = 1000;
        disconnectedAt = 0;
      };
      socket.onmessage = (event) => {
        try {
          const notice = JSON.parse(event.data);
          if (notice?.type === "change" && Array.isArray(notice.kinds)) {
            publishChange(deviceId, notice.kinds);
            const q = notice.quality;
            if (q && typeof q.stream === "string" && Number.isSafeInteger(q.at) && typeof q.value?.available === "boolean") publishQuality(deviceId, q.stream, q.at, q.value);
            if (notice.kinds.some((k: string) => ["stream", "presence", "sync"].includes(k))) void refresh();
          }
          if (notice?.type === "invalidate") {
            // A terminal hint only closes the matching local epoch. REST remains
            // authoritative for live state and every subsequent manual START.
            if (notice.stream) coordinatorRef.current.handleStreamStateEvent(notice.stream);
            void refresh();
          }
        } catch {
          socket?.close();
        }
      };
      socket.onclose = (event) => {
        if (disposed) return;
        socket = null;
        disconnectedAt = Date.now();
        if (event.code === 4401 || event.code === 4403 || event.code === 4404) {
          retryEnabled = false;
          void refresh();
          return;
        }
        retryTimer = setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 15000);
      };
      socket.onerror = () => socket?.close();
    };

    connect();
    // During a disconnect, use the existing REST status path. The BFF
    // reconnects after 60 seconds and triggers a fresh snapshot.
    const fallbackTimer = setInterval(() => {
      if (
        retryEnabled &&
        socket?.readyState !== WebSocket.OPEN &&
        Date.now() - disconnectedAt >= 5000
      ) void refresh();
    }, 5000);
    return () => {
      disposed = true;
      clearInterval(fallbackTimer);
      if (retryTimer) clearTimeout(retryTimer);
      socket?.close();
    };
  }, [selectedDevice?.device_id, canView]);

  // Смена выбранного терминала
  const handleSelectDevice = async (device: DeviceListItem) => {
    if (selectionPending.current) return;

    if (selectedDevice?.device_id === device.device_id) return;
    selectionPending.current = true;
    try {
      setBannerError(null);
      setRefusalNotice(null);
      await stopSession();
      setSearchParams({ device_id: String(device.device_id) }, { replace: true });
      setFreshFrames(false);
      setVideoResolution("");
      setDisplayMode("fit");
      setStatusText("Не запущена");

    } finally {
      selectionPending.current = false;
    }
  };

  // Keep the measurements local. Device and lease identifiers never enter the timeline.
  const attachVideo = useCallback((stream: MediaStream, started: number, role: "viewer" | "publisher") => {
    const video = videoRef.current;
    if (!video) return;
    const received = performance.now();
    video.srcObject = stream;
    video.requestVideoFrameCallback?.((now, frame) => {
      if (videoRef.current !== video || video.srcObject !== stream) return;
      const { captureTime } = frame as VideoFrameCallbackMetadata & { captureTime?: number };
      const end = Math.max(now, frame.expectedDisplayTime);
      const name = `l4media.${role}.first-frame`;
      performance.clearMeasures(name);
      performance.measure(name, {
        start: started, end,
        detail: {
          trackMs: received - started,
          renderMs: end - received,
          frameAgeMs: captureTime != null && captureTime <= end ? end - captureTime : null,
        },
      });
    });
    video.play().catch(() => {});
  }, []);

  const createPlayer = useCallback((startedAt: number, role: "publisher" | "viewer", signal?: AbortSignal) => {
    const current = () => janusClientRef.current === client && !signal?.aborted;
    const client = new JanusStreamingClient({
      onRemoteTrack: stream => {
        if (current()) attachVideo(stream, startedAt, role);
      },
      onStatusChange: status => {
        if (!current()) return;
        if (status === "connecting") setStatusText("Соединение с медиасервером...");
        if (status === "streaming" || status === "webrtcup") {
          setStatusText("Ожидание изображения");
          setStreamStage("running");
          setIsSessionActive(true);
        }
      },
      onError: err => {
        if (!current()) return;
        const text = typeof err === "string" ? err : err.message;
        message.error(text);
        setStatusText(`Ошибка медиасервера: ${text}`);
      },
    });
    return client;
  }, [attachVideo]);

  // Подключение зрителя (Viewer)
  const handleViewerConnect = useCallback(
    async (deviceId: number) => {
      if (janusClientRef.current || coordinatorRef.current.session) return;
      terminalFailureRef.current = false;
      setBannerError(null);
      setRefusalNotice(null);
      setStreamStage("starting");
      setStatusText("Запрос аренды для просмотра...");

      const client = createPlayer(performance.now(), "viewer");
      janusClientRef.current = client;
      try {
        const sessionData = await createVideoSession(deviceId, 3);
        if (janusClientRef.current !== client) return;
        if (!sessionData.stream_instance_id) throw new Error("Publisher epoch unavailable");
        coordinatorRef.current.startSession({
          deviceId,
          leaseId: "",
          streamInstanceId: sessionData.stream_instance_id,
          publisherOwned: false,
        });
        setActiveStream({ stream_instance_id: sessionData.stream_instance_id, descriptor: sessionData.descriptor });

        await client.start(janusTarget(sessionData));
        if (janusClientRef.current !== client) return;
        setIsSessionActive(true);
        setStreamStage("running");
        setStatusText("Ожидание изображения");
      } catch (err: any) {
        if (janusClientRef.current !== client || (err instanceof DOMException && err.name === "AbortError")) return;
        const formatted = formatVideoError(err);
        setBannerError({ code: "viewer_connect_failed", message: formatted.message });
        message.error(formatted.message);
        setIsSessionActive(false);
        await stopSession();
        setStreamStage("failed");
        setStatusText(formatted.message);
      }
    },
    [createPlayer, stopSession]
  );

  // Запуск трансляции оператором
  const startSource = async (source: string) => {
    if (startAttemptRef.current || coordinatorRef.current.session) return;
    terminalFailureRef.current = false;
    if (!selectedDevice) return;
    if (cameraOnly && (cameraSettingsBusy || !nativeStartReady)) return;
    if (selectedDevice.status !== "online") {
      message.warning("Терминал не на связи (offline). Запуск трансляции невозможен.");
      return;
    }

    setBannerError(null);
    setRefusalNotice(null);
    setStreamStage("starting");
    setStatusText(cameraOnly ? "Проверка камеры…" : "Подключение к медиасерверу…");
    const startedAt = performance.now();
    const attempt = new CameraAttempt(cameraOnly ? 120000 : null);
    startAttemptRef.current = attempt;
    playbackAttemptRef.current = attempt;
    const deviceId = selectedDevice.device_id;
    let unregisteredLease: string | undefined;
    let admissionTicket: string | undefined;
    const client = createPlayer(startedAt, "publisher", attempt.signal);
    janusClientRef.current = client;
    const cancelOpening = () => void client.stop();
    attempt.signal.addEventListener("abort", cancelOpening, { once: true });

    try {
      // Resolve the browser path before acquiring a lease or starting a metered source.
      const wsUrl = getJanusWsUrl("/janus-ws");
      if (cameraOnly) {
        admissionTicket = await prepareCameraPublisher(deviceId, attempt, client, wsUrl, codecPolicy, selectedProfile, setStatusText);
      } else await client.prepare(wsUrl);
      attempt.check();
      setStatusText("Запуск видео…");
      // 1. Оператор запрашивает аренду со scope 'stream'
      const publisher = await acquirePublisher(deviceId, source, cameraOnly);
      unregisteredLease = publisher.id;
      attempt.check();
      setActiveLeaseId(publisher.id);
      leaseRef.current = { id: publisher.id, deviceId };
      unregisteredLease = undefined; // stopSession owns cleanup from this point.
      const { mode, source_id } = publisher;
      setStatusText("Запуск видеопотока на терминале...");
      const { response: startRes, session, target } = await publisher.start(selectedProfile, codecPolicy, admissionTicket);
      attempt.check();
      coordinatorRef.current.startSession(session);
      await client.start(target);
      attempt.check();

      // Успешный запуск
      setActiveStream({
        state: (startRes.state as any) || "running",
        mode,
        source_id,
        stream_instance_id: startRes.stream_instance_id,
        descriptor: startRes.descriptor,
      });
      setStreamStage("running");
      setIsSessionActive(true);
      setStatusText("Ожидание изображения");
    } catch (err: any) {
      if (attempt.signal.aborted) {
        if (unregisteredLease) await releasePublisher(deviceId, unregisteredLease);
        if (attempt.timedOut && startAttemptRef.current === attempt) {
          await stopSession("start_timeout");
          setStreamStage("failed");
          setStatusText("Время запуска истекло. Проверьте состояние терминала перед новым запуском.");
        }
        return;
      }
      const formatted = formatVideoError(err);
      setBannerError({ code: formatted.code || "start_failed", message: formatted.message });
      message.error(formatted.message);
      setActiveStream(null);
      setIsSessionActive(false);
      await stopSession("start_failed");
      setStreamStage("failed");
      setStatusText(formatted.message);
    } finally {
      attempt.signal.removeEventListener("abort", cancelOpening);
      attempt.finish();
      if (startAttemptRef.current === attempt) startAttemptRef.current = null;
    }
  };

  // Остановка трансляции оператором
  const handleOperatorStop = async () => {
    startAttemptRef.current?.cancel();
    if (!selectedDevice) return;
    setStreamStage("stopping");
    // The coordinator owns STOP and release for both desktops and cameras.
    // Pending leases are handled by stopSession, observers only detach.
    await stopSession("operator_stop");
    message.info("Трансляция остановлена");
  };

  // Переключение режима удалённого управления
  const handleToggleControl = async () => {
    if (selectionPending.current) return;
    if (rc.status === "active") {
      await rc.disable("operator_manual");
      if (await coordinatorRef.current.detachInput()) message.info("Удалённое управление отключено");
      else message.warning("Ввод отключён локально. Сервер не подтвердил переход к просмотру.");
    } else {
      if (activeStream?.mode === "usb-camera") {
        message.warning("Управление мышью недоступно в режиме трансляции камеры");
        return;
      }
      if (activeStream?.mode && activeStream.mode !== "desktop") {
        message.warning("Управление мышью доступно только в подтверждённом режиме рабочего стола");
        return;
      }
      const display = inventory?.displays.find(d =>
        d.id === activeStream?.source_id || d.desktop_id === activeStream?.source_id
      );
      if (!activeLeaseId || display?.policy === "view" || display?.policy === "denied") {
        message.warning("Этот экран доступен только для просмотра");
        return;
      }
      try {
        inputLease.current = activeLeaseId;
        if (await rc.enable()) {
          message.success("Управление активировано");
        }
      } catch (err: any) {
        // обработано в хуке
      }
    }
  };

  // Очистка при размонтировании
  useEffect(() => {
    const handleUnload = () => {
      pendingWall.current?.stream.pageHide();
      const cur = leaseRef.current;
      if (!cur) return;
      leaseRef.current = null;
      if (coordinatorRef.current.session?.leaseId === cur.id) {
        void coordinatorRef.current.stopSession("pagehide", releaseOnPageHide);
      } else void releaseOnPageHide(cur.deviceId, cur.id);
      clearPlayer();
      setStreamStage("idle");
    };
    window.addEventListener("pagehide", handleUnload);

    return () => {

      window.removeEventListener("pagehide", handleUnload);
      void pendingWall.current?.stream.close();
      void stopSessionRef.current();
    };
  }, []);

  // Человекочитаемое имя активного источника
  const activeSourceLabel = useMemo(() => {
    if (!activeStream || activeStream.state === "stopped" || (!activeStream.source_id && !activeStream.mode)) {
      return null;
    }
    const mode = activeStream.mode || "desktop";
    const srcId = String(activeStream.source_id ?? "");

    if (mode === "desktop" && inventory?.displays?.length) {
      const isGeneric = srcId === "0" || srcId === "disp" || srcId === "desktop" || srcId === "";
      const disp =
        inventory.displays.find(
          (d: DisplaySource) =>
            String(d.id) === srcId ||
            String(d.desktop_id) === srcId ||
            (isGeneric && (d.is_primary || d.primary))
        ) || (isGeneric ? inventory.displays[0] : null);

      if (disp) {
        const res = disp.resolution || (disp.width && disp.height ? `${disp.width}×${disp.height}` : null);
        const isPrimary = disp.is_primary ?? disp.primary;
        let name = disp.name?.replace(/desktop\s*#?\d*/gi, "").replace(/#\d+/g, "").trim();
        const label = isPrimary ? (name ? `Основной экран (${name})` : "Основной экран") : (name || "Монитор");
        return `${label}${res ? ` (${res})` : ""}`;
      }
    }

    if (mode === "usb-camera" && inventory?.cameras?.length) {
      const isGeneric = srcId === "0" || srcId === "cam" || srcId === "camera" || srcId === "";
      const cam =
        inventory.cameras.find(
          (c: CameraSource) =>
            String(c.id) === srcId ||
            String(c.camera_id) === srcId
        ) || (isGeneric ? inventory.cameras[0] : null);

      if (cam && cam.name) {
        return cam.name;
      }
    }

    if (mode === "desktop") {
      return "Рабочий стол (основной экран)";
    }
    if (mode === "usb-camera") {
      return "Камера терминала";
    }

    return "Источник видео";
  }, [activeStream, inventory]);

  const isCameraMode = activeStream?.mode === "usb-camera";

  const handleOperatorStart = () => startSource(selectedSourceKey);
  useEffect(() => {
    if (!cameraOnly || !selectedDevice || pendingCamera.current !== selectedDevice.device_id ||
        inventoryDeviceId !== selectedDevice.device_id || loadingInventory || cameraSettingsBusy) return;
    pendingCamera.current = null;
    if (!canView || selectedDevice.is_blocked || selectedDevice.status !== "online") return;
    if (isOperator && nativeStartReady) void handleOperatorStart();
    else if (isViewer) void handleViewerConnect(selectedDevice.device_id);
    else message.info("Источник камеры пока недоступен");
  });
  useEffect(() => {
    const intent = pendingDesktop.current;
    if (!intent || intent.device !== selectedDevice?.device_id || intent.source !== selectedSourceKey) return;
    pendingDesktop.current = null;
    if (isOperator) void startSource(intent.source);
    else if (isViewer) void handleViewerConnect(intent.device);
  });
  const busy = streamStage === "starting" || streamStage === "stopping";
  const sources = useMemo(() => inventoryDeviceId === selectedDevice?.device_id ? [
    ...(inventory?.displays || []).map((d, i) => ({
      key: `desktop:${d.id || d.desktop_id || i}`, name: getDisplayName(d, i),
      detail: [d.resolution || (d.width && d.height ? `${d.width}×${d.height}` : ""), (d.primary || d.is_primary) && "Основной"].filter(Boolean).join(" · "), disabled: false,
    })),
    ...(inventory?.cameras || []).map((c, i) => ({
      key: `usb-camera:${c.id || c.camera_id || i}`, name: getCameraName(c, i), detail: "USB", disabled: c.available === false,
    })),
  ] : [], [inventoryDeviceId, selectedDevice?.device_id, inventory]);
  const visibleDevices = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return devices;
    return devices.filter(d => [d.device_id, d.sn, d.description, terminalNames[d.device_id], terminalAddresses[d.device_id]]
      .join(" ").toLowerCase().includes(term));
  }, [query, devices, terminalNames, terminalAddresses]);
  const treeData = useMemo(() => visibleDevices.map(d => ({
    key: d.device_id,
    title: [d.device_id, terminalNames[d.device_id]].filter(Boolean).join(" · "),
    icon: <DesktopOutlined />, disabled: busy || d.is_blocked, isLeaf: false,
    children: d.device_id === selectedDevice?.device_id ? sources.map(src => ({
      key: src.key, title: src.name, disabled: src.disabled, isLeaf: true,
      icon: src.key.startsWith("desktop:") ? <DesktopOutlined /> : <VideoCameraOutlined />,
    })) : undefined,
  })), [visibleDevices, terminalNames, busy, selectedDevice?.device_id, sources]);
  const selectDevice = async (d: DeviceListItem) => {
    if (selectionPending.current || d.is_blocked || busy) return;
    if (d.device_id === selectedDevice?.device_id && !cameraOnly) { await goBack(false); return; }
    setOpenedSource("");
    await handleSelectDevice(d);
    if (cameraOnly) {
      pendingCamera.current = d.device_id;
      setCameraCatalog(false);
    }
  };
  const openSource = async (key: string) => {
    if (!selectedDevice || !canView || busy || selectionPending.current || selectedDevice.is_blocked || selectedDevice.status !== "online") return;
    if (openedSource === key && isSessionActive) return;
    selectionPending.current = true;
    try {
      if (coordinatorRef.current.session) await stopSession();
      pendingDesktop.current = { device: selectedDevice.device_id, source: key };
      setOpenedSource(key);
      setSelectedSourceKey(key);

    } finally { selectionPending.current = false; }
  };
  const goBack = async (root: boolean) => {
    if (selectionPending.current || busy) return;
    selectionPending.current = true;
    pendingCamera.current = null;
    pendingDesktop.current = null;
    try {
      await stopSession();
      setOpenedSource("");
      if (root) {
        setSearchParams({}, { replace: true });
        setCameraCatalog(true);
      }
    } finally { selectionPending.current = false; }
  };
  const showPlayer = selectedDevice && (cameraOnly ? !cameraCatalog : !!openedSource);
  const mayOpenWall = canView && isOperator;
  if (mayOpenWall && searchParams.get("wall") === "1" && !searchParams.has("device_id") && !searchParams.has("sn")) {
    return <VideoWall handoff={pendingWall} camera={cameraOnly} org={orgId} devices={visibleDevices} names={terminalNames} addresses={terminalAddresses}
      loading={loadingDevices} refresh={loadDevices} query={query} onQuery={setQuery}
      mobile={isMobile} exit={() => setSearchParams({}, { replace: true })} />;
  }
  const wallBusy = busy || rc.status === "acquiring" || (isSessionActive && !coordinatedSession);
  const openWall = async () => {
    if (!mayOpenWall || wallBusy || selectionPending.current || pendingWall.current) return;
    selectionPending.current = true;
    try {
      const coordinator = coordinatorRef.current;
      const session = coordinator.session;
      if (isSessionActive || session) {
        const client = janusClientRef.current;
        if (!client || !session?.streamInstanceId || session.publisherOwned === false ||
            !selectedDevice || selectedDevice.device_id !== session.deviceId ||
            session.leaseId !== leaseRef.current?.id || !selectedSourceKey || startAttemptRef.current) {
          message.info("Дождитесь завершения подключения");
          return;
        }
        if (inputLease.current === session.leaseId || rcRef.current.status === "active" || rcRef.current.lease) {
          await rcRef.current.disable("wall");
          if (!await coordinator.detachInput()) {
            message.warning("Сервер не подтвердил отключение управления. Повторите переход к видеостене.");
            return;
          }
        }
        if (coordinator.session !== session || janusClientRef.current !== client ||
            session.leaseId !== leaseRef.current?.id || rcRef.current.status === "acquiring") return;
        const media = videoRef.current?.srcObject;
        const stream = new WallStream(session.deviceId, selectedSourceKey, () => {}, orgId, {
          client, coordinator, media: media instanceof MediaStream ? media : undefined,
        });
        pendingWall.current = {
          stream, device: selectedDevice, source: selectedSourceKey,
          label: cameraOnly ? terminalAddresses[session.deviceId] || "Камера" : activeSourceLabel || "Экран",
        };
        coordinatorRef.current = createCoordinator();
        janusClientRef.current = null;
        playbackAttemptRef.current = null;
        clearPlayer();
      }
      pendingCamera.current = null;
      pendingDesktop.current = null;
      setOpenedSource("");
      setCameraCatalog(true);
      setStreamStage("idle");
      setStatusText("Не запущена");
      setBannerError(null);
      setSearchParams({ wall: "1" }, { replace: !!selectedDevice });
    } catch {
      message.error("Не удалось перейти к наблюдению. Проверьте управление и повторите попытку.");
    } finally { selectionPending.current = false; }
  };
  const toggleLabel = treeVisible ? "Скрыть дерево" : "Показать дерево";
  const treeToggle = !cameraOnly && !isMobile && <button className="screen-tree-toggle" type="button"
    title={toggleLabel} aria-label={toggleLabel} aria-expanded={treeVisible} onClick={() => setTreeVisible(v => !v)}>
    {treeVisible ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
  </button>;
  return (
    <div className="video-browser">
      {!cameraOnly && !isMobile && <aside className="screen-tree" hidden={!treeVisible}>
        <header><DesktopOutlined /> Компьютеры <span>{visibleDevices.length}</span></header>
        {selectedDevice && <label><SearchOutlined /><input type="search" aria-label="Поиск по дереву" placeholder="Номер, имя или адрес"
          value={query} onChange={e => setQuery(e.target.value)} /></label>}
        <Tree blockNode showIcon expandedKeys={selectedDevice ? [selectedDevice.device_id] : []}
          selectedKeys={openedSource ? [openedSource] : selectedDevice ? [selectedDevice.device_id] : []}
          onExpand={(_, info) => { if (typeof info.node.key === "number") {
            const device = devices.find(d => d.device_id === info.node.key);
            if (info.expanded && device) void selectDevice(device);
            else if (!info.expanded) void goBack(true);
          } }}
          onSelect={(_, info) => {
            const device = devices.find(d => d.device_id === info.node.key);
            if (device) void selectDevice(device);
            else if (typeof info.node.key === "string") void openSource(info.node.key);
          }}
          treeData={treeData} />
      </aside>}
      <main>
        <div hidden={!!showPlayer || (!cameraOnly && !!selectedDevice)}>
          <MediaPicker camera={cameraOnly} treeToggle={treeToggle} devices={showPlayer || (!cameraOnly && selectedDevice) ? [] : visibleDevices} query={query} onQuery={setQuery}
            onWall={mayOpenWall && !wallBusy ? openWall : undefined} terminalAddresses={terminalAddresses}
            terminalNames={terminalNames} selectedDevice={selectedDevice} loading={loadingDevices} onRefresh={loadDevices}
            onSelectDevice={d => void selectDevice(d)} />
        </div>
        {selectedDevice && (!cameraOnly || showPlayer) && (
            <div className={showPlayer ? "media-view" : "screen-sources"}>
              {!showPlayer && <>
                <header>
                  {treeToggle}
                  <button disabled={busy} onClick={() => void goBack(true)}>Обзор парка</button>
                  <strong>№ {selectedDevice.device_id} {terminalNames[selectedDevice.device_id]}</strong>
                  {mayOpenWall && <button className="screen-accent" disabled={wallBusy} onClick={openWall}>
                    <AppstoreOutlined /> Видеостена</button>}
                </header>
                <section>
                  <h3>Выберите источник</h3>
                  <p>{terminalAddresses[selectedDevice.device_id] || selectedDevice.sn}</p>
                  <div className="screen-source-list">
                    {loadingInventory ? <Spin /> : sources.length ? sources.map(src =>
                      <button key={src.key} disabled={src.disabled || busy || !canView || selectedDevice.status !== "online"}
                        onClick={() => void openSource(src.key)}>
                        {src.key.startsWith("desktop:") ? <DesktopOutlined /> : <VideoCameraOutlined />}
                        <span>{src.name}<small>{src.detail}</small></span><PlayCircleOutlined />
                      </button>) : <p>Нет доступных источников</p>}
                  </div>
                </section>
              </>}
              {/* 1. Контекст выбранного терминала */}
              {bannerError && (
                <RefusalReasonCard
                  code={bannerError.code}
                  rawMessage={bannerError.message}
                  onClose={() => setBannerError(null)}
                  onRetry={isOperator ? handleOperatorStart : () => handleViewerConnect(selectedDevice.device_id)}
                  onSubscriptions={() => navigate("/licenses")}
                  onStopActiveSession={handleOperatorStop}
                />
              )}

              {refusalNotice && (
                <Alert
                  type="error"
                  showIcon
                  message={refusalNotice}
                  description="Второй оператор не может перехватить управление до завершения текущего сеанса."
                  closable
                  onClose={() => setRefusalNotice(null)}
                />
              )}

              {/* Источник и профиль доступны до запуска в одной компактной строке. */}
              <CameraSettings key={`${cameraOnly}:${selectedDevice.device_id}`} enabled={cameraOnly} device={selectedDevice.device_id}
                org={orgId} operator={isOperator} freshFrames={freshFrames}
                viewing={isSessionActive || streamStage === "starting" || streamStage === "stopping"}
                codecPolicy={codecPolicy} onCodecPolicy={setCodecPolicy} adaptiveQuality={adaptiveQuality}
                onAdaptiveQuality={setAdaptiveQuality} adaptationAvailable={!!(isSessionActive && coordinatedSession?.qualityWriterKey && coordinatedSession.publisherOwned !== false)}
                onRefresh={() => void fetchDeviceInfo(selectedDevice.device_id, true)}
                onBusy={setCameraSettingsBusy}>
              <VideoToolbar settingsOnly={!showPlayer}
                treeToggle={treeToggle} onSources={() => void goBack(false)}
                onWall={mayOpenWall ? openWall : undefined} wallBusy={wallBusy}
                pointerPaused={pointerPaused} onPausePointer={() => setPointerPaused(p => !p)} geometryKnown={geometryKnown}
                qualityReduced={!!(runtimeQuality?.available && runtimeQuality.applied_kbps !== undefined
                  && runtimeQuality.ceiling_kbps !== undefined && runtimeQuality.applied_kbps < runtimeQuality.ceiling_kbps
                  && (runtimeQuality.report_age_ms ?? Infinity) < 3000)}
                metrics={activeStream?.stream_instance_id ? <StreamQualityDetails
                  stream={activeStream.stream_instance_id} profile={cameraOnly ? undefined : activeStream.descriptor?.profile_id}
                  codec={(activeStream.actual_descriptor || activeStream.descriptor)?.tracks[0]?.codec}
                  videoRef={videoRef} monitor={monitor} quality={runtimeQuality} /> : undefined}
                cameraOnly={cameraOnly} settingsBusy={cameraSettingsBusy} cameraStartReady={nativeStartReady}
                device={selectedDevice} name={terminalNames[selectedDevice.device_id]} address={terminalAddresses[selectedDevice.device_id]}
                inventory={inventory} source={selectedSourceKey} profile={selectedProfile}
                codecPolicy={codecPolicy} onCodecPolicy={setCodecPolicy}
                activeCodec={(activeStream?.actual_descriptor || activeStream?.descriptor)?.tracks[0]?.codec}
                onProfile={setSelectedProfile} loadingInventory={loadingInventory}
                onRefresh={() => fetchDeviceInfo(selectedDevice.device_id, true)}
                onSelectTerminal={() => void goBack(true)}
                stage={streamStage} active={isSessionActive} freshFrames={freshFrames} statusText={statusText}
                sourceLabel={activeSourceLabel || undefined} resolution={videoResolution}
                operator={isOperator} onStart={isOperator ? handleOperatorStart : () => void handleViewerConnect(selectedDevice.device_id)}
                onStop={isOperator ? handleOperatorStop : () => void stopSession("viewer_stop")}
                displayMode={displayMode} onDisplayMode={setDisplayMode}
                onFullscreen={() => { void playerContainerRef.current?.requestFullscreen().catch(() => message.warning("Полноэкранный режим недоступен")); }}
                control={{
                  rcStatus: rc.status, presence: rc.presence, lease: rc.lease, busyOwner: rc.busyOwner,
                  isSessionActive, isCameraMode, isTerminalOnline: selectedDevice.status === "online",
                  onEnableControl: handleToggleControl, onDisableControl: handleToggleControl,
                  onSendShortcut: rc.sendShortcut, onSendKey: rc.sendKey, lastCommandResult: rc.lastClickResult, isMobile,
                }}
              />
              </CameraSettings>
              {showPlayer && <VideoPlayerScreen
                monitor={monitor}
                pointerPaused={pointerPaused} onPointerPaused={setPointerPaused} onGeometryKnown={setGeometryKnown}
                fullSourceFrame={activeStream?.descriptor?.contract_version === 3
                  && activeStream.descriptor.source_type === "desktop"}
                cameraOnly={cameraOnly}
                containerRef={playerContainerRef}
                displayMode={displayMode}
                onFrameStateChange={setFreshFrames} onResolutionChange={setVideoResolution}
                selectedDevice={selectedDevice}
                videoRef={videoRef}
                isSessionActive={isSessionActive}
                streamStage={streamStage}
                errorMessage={bannerError?.message}
                isViewer={isViewer}
                isCameraMode={cameraOnly || isCameraMode}
                streamMode={activeStream?.mode}
                onRetryStream={isOperator ? handleOperatorStart : () => handleViewerConnect(selectedDevice.device_id)}
                onRefreshTerminal={() => fetchDeviceInfo(selectedDevice.device_id, true)}
                rc={{
                  status: rc.status,
                  presence: rc.presence,
                  sendMove: rc.sendMove,
                  sendClick: rc.sendClick,
                  sendDrag: rc.sendDrag,
                  sendWheel: rc.sendWheel,
                  sendKey: rc.sendKey,
                  busyOwner: rc.busyOwner,
                }}
              />
              }
            </div>
          )}
      </main>
    </div>
  );
}
