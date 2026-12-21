import { openPortalChannel, type PortalChannel } from "../utils/portalSocket";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notification } from "antd";
import {
  changeControlScope,
  getNackMessage,
  ClickResult,
  ControlAgentStatus,
  ControlLease,
  ControlWsInbound,
  ControlWsOutbound,
} from "../api/video";

export type RemoteControlStatus =
  | "idle"
  | "acquiring"
  | "active"
  | "busy"
  | "agent_offline"
  | "desktop_locked"
  | "error";

export interface UseRemoteControlOptions {
  deviceId: number | null;
  isSessionActive: boolean;
  leaseId?: string | null;
  streamMode?: string | null;
  streamInstanceId?: string | null;
  onStreamState?: (event: { state?: string; reason?: string; stream_instance_id?: string; error?: import("../utils/sessionLifecycle").StreamStateEvent["error"] }) => void;
  onLeaseLost?: (reason: string) => void;
  onErrorMessage?: (msg: string) => void;
  onClickResult?: (result: ClickResult) => void;
}

export function useRemoteControl({
  deviceId,
  isSessionActive,
  leaseId,
  streamMode,
  streamInstanceId,
  onStreamState,
  onLeaseLost,
  onErrorMessage,
  onClickResult,
}: UseRemoteControlOptions) {
  const [status, setStatus] = useState<RemoteControlStatus>("idle");
  const [presence, setPresence] = useState<ControlAgentStatus | null>(null);
  const [lease, setLease] = useState<ControlLease | null>(null);
  const [lastClickResult, setLastClickResult] = useState<ClickResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busyOwner, setBusyOwner] = useState<string | null>(null);

  const wsRef = useRef<PortalChannel | null>(null);
  const leaseRef = useRef<ControlLease | null>(null);
  const helloTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeDeviceIdRef = useRef<number | null>(deviceId);
  activeDeviceIdRef.current = deviceId;
  const identity = useRef({leaseId, streamInstanceId, isSessionActive});
  identity.current = {leaseId,streamInstanceId,isSessionActive};
  const attempt = useRef(0);
  const cancelHello = useRef<(() => void) | null>(null);

  // Track currently held keys for safe release on teardown
  const pressedKeysRef = useRef<Set<number>>(new Set());

  // Pending move throttling
  const lastMoveSentTimeRef = useRef<number>(0);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);
  const moveTimerRef = useRef<ReturnType<typeof setTimeout>>(null);

  // Pending click promises (client_ref -> resolver)
  const pendingClicksRef = useRef<
    Map<
      string,
      {
        resolve: (res: ClickResult) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >
  >(new Map());

  const clearMoveThrottle = () => {
    if (moveTimerRef.current) {
      clearTimeout(moveTimerRef.current);
      moveTimerRef.current = null;
    }
    pendingMoveRef.current = null;
  };

  const clearPendingClicks = () => {
    pendingClicksRef.current.forEach(({ resolve, timer }) => {
      clearTimeout(timer);
      resolve({ result: "unconfirmed" });
    });
    pendingClicksRef.current.clear();
  };


  const sendWsMessage = useCallback((msg: ControlWsInbound): boolean => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  const disable = useCallback(
    async (reason = "normal") => {
      clearMoveThrottle();
      ++attempt.current;
      cancelHello.current?.();
      cancelHello.current = null;
      clearPendingClicks();

      if (helloTimeoutRef.current) {
        clearTimeout(helloTimeoutRef.current);
        helloTimeoutRef.current = null;
      }

      if (reason !== "failed") {
        setStatus("idle");
        setErrorMessage(null);
        setBusyOwner(null);
      }

      leaseRef.current = null;
      setLease(null);

      // Safely release any pressed keys before disconnecting
      if (
        pressedKeysRef.current.size > 0 &&
        wsRef.current &&
        wsRef.current.readyState === WebSocket.OPEN
      ) {
        for (const vk of pressedKeysRef.current) {
          try {
            wsRef.current.send(JSON.stringify({ type: "key_event", kind: "up", vk }));
          } catch {
            // ignore
          }
        }
      }
      pressedKeysRef.current.clear();

      if (wsRef.current) {
        const socket = wsRef.current;
        wsRef.current = null;
        socket.onopen = null;
        socket.onclose = null;
        socket.onerror = null;
        socket.onmessage = null;
        try {
          socket.close();
        } catch {
          // ignore
        }
      }

    },
    []
  );

  const inputHeartbeat = useCallback((id: string) => {
    if (leaseRef.current?.lease_id === id) sendWsMessage({ type: "input_heartbeat" });
  }, [sendWsMessage]);
  const enable = useCallback(async (): Promise<boolean> => {
    if (!deviceId || !isSessionActive || !leaseId || !streamInstanceId || wsRef.current || streamMode !== "desktop") return false;
    const generation = ++attempt.current;
    const current = () => generation === attempt.current && identity.current.isSessionActive &&
      identity.current.leaseId === leaseId && identity.current.streamInstanceId === streamInstanceId &&
      activeDeviceIdRef.current === deviceId;
    setStatus("acquiring");
    setErrorMessage(null);
    setBusyOwner(null);

    try {
      const leaseData = await changeControlScope(deviceId, "input", leaseId, streamInstanceId);
      if (leaseData.lease_id !== leaseId || leaseData.scope !== "input") throw new Error("Сменилась аренда экрана");
      if (!current()) {
        if (attempt.current === generation + 1) void changeControlScope(deviceId, "stream", leaseId, streamInstanceId).catch(() => {});
        return false;
      }
      leaseRef.current = leaseData;
      setLease(leaseData);

      const ws = openPortalChannel({ channel: "control", device: deviceId, lease: leaseData.lease_id });
      wsRef.current = ws;

      const helloPromise = new Promise<void>((resolve, reject) => {
        cancelHello.current = () => reject(new Error("Управление отключено"));
        helloTimeoutRef.current = setTimeout(() => {
          helloTimeoutRef.current = null;
          reject(new Error("Таймаут инициализации WebSocket"));
        }, 5000);

        ws.onmessage = (event) => {
          if (wsRef.current !== ws) return;
          try {
            const data: ControlWsOutbound = JSON.parse(event.data);
            if (data.type === "hello") {
              if (!current() || data.lease_id !== leaseId) {
                reject(new Error("Сменилась аренда экрана"));
                return;
              }
              cancelHello.current = null;
              inputHeartbeat(leaseId);
              if (helloTimeoutRef.current) {
                clearTimeout(helloTimeoutRef.current);
                helloTimeoutRef.current = null;
              }
              setStatus("active");
              resolve();
              return;
            }

            if (data.type === "presence") {
              const online = !data.stale && (data.online ?? data.status === "online");
              setPresence({
                online,
                desktop_available: data.desktop_available,
                screen: data.screen,
              });
              if (!online) {
                setStatus("agent_offline");
              } else if (!data.desktop_available) {
                setStatus("desktop_locked");
              } else {
                setStatus("active");
              }
              return;
            }

            if (data.type === "key_result" && data.result !== "injected") {
              onErrorMessage?.(getNackMessage(data.code, data.message));
              return;
            }
            if (data.type === "click_result" || data.type === "action_result" || data.type === "shortcut_result") {
              if (data.client_ref && !pendingClicksRef.current.has(data.client_ref)) return;
              if (data.lease_id && leaseRef.current && data.lease_id !== leaseRef.current.lease_id) {
                return;
              }

              let messageText = data.message;
              if (data.result === "injected") {
                messageText = "Ввод передан терминалу";
              } else if (data.result === "nack") {
                messageText = getNackMessage(data.code, data.message);
                notification.warning({
                  message: "Действие отклонено",
                  description: messageText,
                  duration: 4,
                });
              } else if (data.result === "unconfirmed") {
                messageText = "Результат ввода не подтвержден. Проверьте изображение перед повторным действием.";
                notification.warning({
                  message: "Результат не подтверждён",
                  description: messageText,
                  duration: 4,
                });
              }

              const res: ClickResult = {
                command_id: data.command_id,
                client_ref: data.client_ref,
                result: data.result,
                code: data.code,
                message: messageText,
                latency_ms: data.latency_ms,
              };
              setLastClickResult(res);
              if (onClickResult) {
                onClickResult(res);
              }
              if (data.client_ref && pendingClicksRef.current.has(data.client_ref)) {
                const pending = pendingClicksRef.current.get(data.client_ref)!;
                clearTimeout(pending.timer);
                pending.resolve(res);
                pendingClicksRef.current.delete(data.client_ref);
              }
              return;
            }

            if (data.type === "error") {
              if (data.client_ref) {
                const pending = pendingClicksRef.current.get(data.client_ref);
                if (pending) {
                  pendingClicksRef.current.delete(data.client_ref);
                  clearTimeout(pending.timer);
                  pending.resolve({ result: "nack", code: data.code, message: data.message });
                }
              }
              const msg = data.code === "rate_limited"
                ? "Слишком частые действия"
                : data.message || `Ошибка: ${data.code}`;
              setErrorMessage(msg);
              if (onErrorMessage) {
                onErrorMessage(msg);
              }
              return;
            }

            if (data.type === "stream_state") {
              if (onStreamState) {
                onStreamState({
                  state: data.state,
                  reason: data.reason,
                  stream_instance_id: data.stream_instance_id,
                  error: data.error,
                });
              }
              return;
            }

            if (data.type === "lease_revoked") {
              const msg = `Сессия управления завершена: ${data.reason || "отзыв аренды"}`;
              setErrorMessage(msg);
              if (onErrorMessage) {
                onErrorMessage(msg);
              }
              if (onLeaseLost) {
                onLeaseLost(data.reason || "lease_revoked");
              }
              void disable("revoked");
              return;
            }
          } catch {
            // invalid JSON from server
          }
        };

        ws.onerror = () => {
          if (helloTimeoutRef.current) {
            clearTimeout(helloTimeoutRef.current);
            helloTimeoutRef.current = null;
          }
          if (wsRef.current !== ws) return;
          reject(new Error("Ошибка соединения WebSocket"));
        };

        ws.onclose = (ev) => {
          if (helloTimeoutRef.current) {
            clearTimeout(helloTimeoutRef.current);
            helloTimeoutRef.current = null;
          }
          if (wsRef.current !== ws) return;
          if (ev.code === 4403) {
            setStatus("busy");
            void disable("failed");
          } else {
            void disable("closed");
          }
        };
      });

      await helloPromise;
      return current() && wsRef.current === ws;
    } catch (err: any) {
      if (!current()) {
        return false;
      }
      const respData = err?.response?.data;
      const detail = respData?.detail;
      if (err?.response?.status === 409 || respData?.detail === "lease busy") {
        setStatus("busy");
        if (detail && typeof detail === "object" && detail.code === "lease_taken") {
          const owner = detail.owner_role
            ? `${detail.owner_role} (${detail.owner_masked || detail.owner_user_id || "..."})`
            : "другой оператор";
          const exp = detail.expires_at
            ? ` до ${new Date(detail.expires_at).toLocaleTimeString()}`
            : "";
          setBusyOwner(owner);
          const msg = `Терминал занят: ${owner}${exp}`;
          setErrorMessage(msg);
          if (onErrorMessage) onErrorMessage(msg);
        } else {
          const owner =
            (detail && typeof detail === "object" ? detail.owner_user_id : null) ||
            "другой оператор";
          setBusyOwner(owner);
          const msg = `Управление занято другим оператором (#${owner})`;
          setErrorMessage(msg);
          if (onErrorMessage) onErrorMessage(msg);
        }
      } else {
        setStatus("error");
        const detailMessage = typeof detail === "string"
          ? detail
          : detail?.message || detail?.detail || detail?.code;
        const msg = detailMessage || err?.message || "Ошибка включения управления";
        setErrorMessage(msg);
        if (onErrorMessage) onErrorMessage(msg);
      }
      if (leaseRef.current?.lease_id === leaseId) {
        void changeControlScope(deviceId, "stream", leaseId, streamInstanceId).catch(() => {});
      }
      await disable("failed");
      return false;
    }
  }, [
    deviceId,
    isSessionActive,
    leaseId,
    streamMode,
    streamInstanceId,
    inputHeartbeat,
    disable,
    onErrorMessage,
    onClickResult,
    sendWsMessage,
  ]);

  const sendKey = useCallback(
    (kind: "down" | "up" | "press", vk: number, text?: string) => {
      if (status !== "active" || streamMode !== "desktop") return false;
      if (kind === "down") {
        pressedKeysRef.current.add(vk);
      } else if (kind === "up") {
        pressedKeysRef.current.delete(vk);
      }
      return sendWsMessage({
        type: "key_event",
        kind,
        vk,
        text,
      });
    },
    [status, streamMode, sendWsMessage]
  );

  const sendMove = useCallback(
    (x: number, y: number) => {
      if (status !== "active" || streamMode !== "desktop") return;

      const clampedX = Math.max(0, Math.min(65535, Math.round(x)));
      const clampedY = Math.max(0, Math.min(65535, Math.round(y)));

      const now = Date.now();
      const throttleIntervalMs = 100; // <= 10 moves per second

      pendingMoveRef.current = { x: clampedX, y: clampedY };

      if (now - lastMoveSentTimeRef.current >= throttleIntervalMs) {
        lastMoveSentTimeRef.current = now;
        sendWsMessage({ type: "pointer_move", x: clampedX, y: clampedY });
        pendingMoveRef.current = null;
      } else if (!moveTimerRef.current) {
        const remaining = throttleIntervalMs - (now - lastMoveSentTimeRef.current);
        moveTimerRef.current = setTimeout(() => {
          moveTimerRef.current = null;
          lastMoveSentTimeRef.current = Date.now();
          if (pendingMoveRef.current) {
            sendWsMessage({
              type: "pointer_move",
              x: pendingMoveRef.current.x,
              y: pendingMoveRef.current.y,
            });
            pendingMoveRef.current = null;
          }
        }, remaining);
      }
    },
    [status, streamMode, sendWsMessage]
  );

  const sendConfirmed = useCallback(
    async (command: Extract<ControlWsInbound, { type: "mouse_click" | "shortcut_action" }>): Promise<ClickResult> => {
      if (status !== "active" || streamMode !== "desktop") return { result: "unconfirmed" };
      const clientRef = crypto.randomUUID();
      return new Promise<ClickResult>((resolve) => {
        const timer = setTimeout(() => {
          pendingClicksRef.current.delete(clientRef);
          const unconfResult: ClickResult = {
            client_ref: clientRef,
            result: "unconfirmed",
            code: "ack_timeout",
            message:
              "Результат ввода не подтвержден. Проверьте изображение перед повторным действием.",
          };
          setLastClickResult(unconfResult);
          if (onClickResult) {
            onClickResult(unconfResult);
          }
          resolve(unconfResult);
        }, 5000);

        pendingClicksRef.current.set(clientRef, { resolve, timer });
        const sent = sendWsMessage({ ...command, client_ref: clientRef });

        if (!sent) {
          clearTimeout(timer);
          pendingClicksRef.current.delete(clientRef);
          const failResult: ClickResult = {
            result: "unconfirmed",
            code: "send_failed",
            message: "Не удалось отправить команду клика",
          };
          setLastClickResult(failResult);
          if (onClickResult) onClickResult(failResult);
          resolve(failResult);
        }
      });
    },
    [status, streamMode, sendWsMessage, onClickResult]
  );

  const sendClick = useCallback((x: number, y: number, button: "left" | "right" = "left") => {
    clearMoveThrottle();
    const clamp = (n: number) => Math.max(0, Math.min(65535, Math.round(n)));
    return sendConfirmed({ type: "mouse_click", x: clamp(x), y: clamp(y), button });
  }, [sendConfirmed]);

  const sendShortcut = useCallback((action: "f12" | "alt_f4" | "win_d") =>
    sendConfirmed({ type: "shortcut_action", action }), [sendConfirmed]);

  const sendDrag = useCallback(
    (x: number, y: number, toX: number, toY: number) => {
      if (status !== "active" || streamMode !== "desktop") return false;
      clearMoveThrottle();
      return sendWsMessage({
        type: "mouse_drag", x, y, to_x: toX, to_y: toY,
      });
    },
    [status, streamMode, sendWsMessage]
  );

  const sendWheel = useCallback(
    (x: number, y: number, delta: number) => {
      if (status !== "active" || streamMode !== "desktop") return false;
      return sendWsMessage({ type: "mouse_wheel", x, y, delta });
    },
    [status, streamMode, sendWsMessage]
  );

  // Auto-disable when session stops
  useEffect(() => {
    if (!isSessionActive && status !== "idle") {
      void disable("session_stopped");
    }
  }, [isSessionActive, status, disable]);

  const prevDeviceIdRef = useRef<number | null>(deviceId);
  useEffect(() => {
    if (prevDeviceIdRef.current !== deviceId) {
      prevDeviceIdRef.current = deviceId;
      void disable("device_changed");
    }
  }, [deviceId, disable]);

  // Cleanup on unmount, pagehide, or broadcast logout
  useEffect(() => {
    const handleUnload = () => void disable("pagehide");
    window.addEventListener("pagehide", handleUnload);

    const channel =
      typeof window !== "undefined" && "BroadcastChannel" in window
        ? new BroadcastChannel("mb-session")
        : null;

    if (channel) {
      channel.onmessage = (event) => {
        if (event.data?.type === "logout") {
          void disable("logout");
        }
      };
    }

    return () => {
      window.removeEventListener("pagehide", handleUnload);
      if (channel) {
        channel.close();
      }
      void disable("unmount");
    };
  }, [disable]);

  return useMemo(
    () => ({
      status,
      presence,
      lease,
      lastClickResult,
      errorMessage,
      busyOwner,
      enable,
      disable,
      inputHeartbeat,
      sendMove,
      sendClick,
      sendDrag,
      sendWheel,
      sendShortcut,
      sendKey,
      setPresence,
    }),
    [
      status,
      presence,
      lease,
      lastClickResult,
      errorMessage,
      busyOwner,
      enable,
      disable,
      inputHeartbeat,
      sendMove,
      sendClick,
      sendDrag,
      sendWheel,
      sendShortcut,
      sendKey,
    ]
  );
}
