import client from "./client";
import { renewPortalLease } from "../utils/portalSocket";
import type { AxiosRequestConfig } from "axios";

export interface VideoSessionResponse {
  mountpoint_id: number;
  sn: string;
  janus_ws: string;
  session_ttl_sec: number;
  pin?: string;
  stream_instance_id?: string;
  resolved_codec?: "h264" | "h265";
  descriptor?: VideoDescriptor;
}

export type CodecPolicy = "auto" | "h264" | "h265";
export type CameraScale = { size: string } | { target_fps: number };
export interface RuntimeQuality {
  report?: {
    supported_targets?: string[];
    actual?: { configured?: { size?: string; target_fps?: number }; coded_width?: number; coded_height?: number; nominal_fps?: number };
  };
  quality_revision?: string;
  bitrate_min_kbps?: number;
  requested_kbps?: number;
  source_origin?: string;
  persistence?: string;
  available: boolean;
  ceiling_kbps?: number;
  applied_kbps?: number;
  generation?: number;
  requested_generation?: number;
  status?: "nominal" | "limited" | "pending" | "unsupported" | "unconfirmed";
  report_age_ms?: number;
  transport_available?: boolean;
  transport_age_ms?: number | null;
  transport_pressure?: boolean | null;
  delivery_kbps?: number | null;
  raw_replaced?: number;
  raster_available?: boolean;
  raster_step?: number | null;
  coded_width?: number | null;
  coded_height?: number | null;
  initial_width?: number;
  initial_height?: number;
  last_idr_bytes?: number | null;
}

export async function getRuntimeQuality(device: number, stream: string, signal: AbortSignal): Promise<RuntimeQuality> {
  const { data } = await client.get<RuntimeQuality>(`/v1/video/devices/${device}/stream/quality`,
    { params: { stream_instance_id: stream }, signal });
  return data;
}

export async function setRuntimeQuality(device: number, lease: string, stream: string, kbps: number, writerKey: string, signal: AbortSignal, rasterStep?: number, qualityRevision?: string, scale?: CameraScale): Promise<void> {
  await client.post(`/v1/video/devices/${device}/stream/quality`, {
    lease_id: lease, stream_instance_id: stream, writer_key: writerKey,
    ...(qualityRevision ? { quality_revision: qualityRevision, target: scale ?? { target_bitrate_kbps: kbps } } : { target_bitrate_kbps: kbps }),
    ...(rasterStep === undefined ? {} : { raster_step: rasterStep }),
  }, { signal });
}
export interface VideoDescriptor {
  contract_version: 3;
  descriptor_revision: string;
  source_type: string;
  source_id: string;
  profile_id: string;
  tracks: { codec: "h264" | "h265"; width: number; height: number; fps: number; codec_profile: string; level_id?: number }[];
}

export interface VideoStatusResponse {
  fresh_rtp?: boolean | null;
  transport_connected?: boolean;
  media_state?: "disconnected" | "stale" | "live" | "unknown";
  streaming: boolean;
  rtp_packets: number;
  bytes: number;
  idle_sec: number | null;
  sn: string;
  last_rtp_at?: number | string | null;
  last_activity?: number | string | null;
}

export async function createVideoSession(
  deviceId: number,
  contractVersion?: 3
): Promise<VideoSessionResponse> {
  const { data } = await client.post<VideoSessionResponse>(
    `/v1/video/devices/${deviceId}/session`, undefined,
    { params: contractVersion ? { contract_version: contractVersion } : undefined }
  );
  return data;
}

export async function getVideoSessionStatus(
  deviceId: number
): Promise<VideoStatusResponse> {
  const { data } = await client.get<VideoStatusResponse>(
    `/v1/video/devices/${deviceId}/session/status`
  );
  return data;
}

export function getJanusWsUrl(wsPath: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host;
  const path = wsPath.startsWith("/") ? wsPath : `/${wsPath}`;
  return `${proto}//${host}${path}`;
}

export interface ControlScreen {
  virtual_x: number;
  virtual_y: number;
  virtual_width: number;
  virtual_height: number;
}

export interface DisplaySource {
  id: string;
  name: string;
  desktop_id?: string;
  resolution?: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  is_primary?: boolean;
  primary?: boolean;
  policy?: "input" | "view" | "denied";
}

export interface CameraSource {
  id: string;
  camera_id?: string;
  name: string;
  available?: boolean;
}

export interface DeviceInventory {
  displays: DisplaySource[];
  cameras: CameraSource[];
  video_codecs?: { hevc_available: boolean; reason_code: string };
}

export interface StreamPresenceInfo {
  descriptor?: VideoDescriptor;
  actual_descriptor?: VideoDescriptor;
  error?: { code?: string; codec?: string; current_stream_terminated?: boolean; auto_restart_allowed?: boolean };
  state?: "stopped" | "starting" | "running" | "stopping" | "failed" | string;
  mode?: "desktop" | "usb-camera" | string;
  source_id?: string;
  stream_instance_id?: string;
  profile?: string;
  reason?: string;
  restart_count?: number;
}

export interface StreamStateResponse {
  agent?: ControlAgentStatus | null;
  sn: string;
  stream?: StreamPresenceInfo | null;
  ingress?: VideoStatusResponse | null;
}

export interface ControlAgentStatus {
  online: boolean;
  desktop_available: boolean;
  screen?: ControlScreen | null;
  last_seen_at?: string | null;
  stale?: boolean;
  inventory?: DeviceInventory | null;
  stream?: StreamPresenceInfo | null;
}

export interface ControlLeaseStatus {
  active: boolean;
  mine: boolean;
  lease_id?: string | null;
  scope?: "console" | "view" | "stream" | "input" | string | null;
  owner_role?: string | null;
  owner_masked?: string | null;
  owner_user_id?: string | null;
  expires_at?: string | null;
  stream_instance_id?: string | null;
  selected_desktop_id?: string | null;
}

export interface ControlStatus {
  agent: ControlAgentStatus;
  lease: ControlLeaseStatus;
}

export interface ControlLease {
  lease_id: string;
  expires_at: string;
  keepalive_sec: number;
  ws_path: string;
  scope?: string;
  owner_role?: string | null;
  owner_masked?: string | null;
  owner_user_id?: string | null;
  owner_session_id?: string | null;
}

export interface StreamStartResponse {
  resolved_codec?: "h264" | "h265";
  descriptor?: VideoDescriptor;
  media?: VideoSessionResponse;
  stream_instance_id: string;
  result: "started" | "already_running" | "switched" | string;
  state?: string;
}

export interface StreamStopResponse {
  result: "stopped" | "already_stopped" | string;
}

export interface ClickResult {
  command_id?: string;
  client_ref?: string;
  result: "injected" | "nack" | "unconfirmed";
  code?: string;
  message?: string;
  latency_ms?: number;
}

export function getNackMessage(code?: string, defaultMsg?: string): string {
  switch (code) {
    case "action_blocked_policy":
      return "Действие запрещено настройками киоска";
    case "action_blocked_winlogon_guard":
      return "Действие отклонено: небезопасное или изменившееся активное окно";
    case "desktop_locked":
      return "Рабочий стол заблокирован. Удалённый ввод недоступен.";
    case "session_unavailable":
      return "Сессия пользователя недоступна. Удалённый ввод отключён.";
    case "insufficient_integrity":
      return "Недостаточный уровень прав для выполнения действия.";
    case "input_injection_failed":
    case "ack_timeout":
      return "Результат ввода не подтвержден. Проверьте изображение перед повторным действием.";
    case "invalid_payload":
      return "Некорректные параметры команды.";
    case "expired":
      return "Срок действия команды истёк.";
    default:
      return defaultMsg || "Команда отклонена терминалом";
  }
}

export type ControlWsOutbound =
  | { type: "hello"; lease_id: string }
  | {
      type: "presence";
      v?: number;
      agent?: string;
      status?: "online" | "offline";
      online?: boolean;
      stale?: boolean;
      desktop_available: boolean;
      screen?: ControlScreen | null;
      timestamp?: string;
    }
  | {
      type: "stream_state";
      state?: string;
      mode?: string;
      source_id?: string;
      stream_instance_id?: string;
      reason?: string;
      error?: StreamPresenceInfo["error"];
    }
  | {
      type: "click_result" | "action_result" | "shortcut_result" | "key_result";
      command_id?: string;
      lease_id?: string;
      sn?: string;
      client_ref?: string;
      result: "injected" | "nack" | "unconfirmed";
      code?: string;
      message?: string;
      latency_ms?: number;
    }
  | {
      type: "error";
      client_ref?: string;
      code: string;
      message?: string;
    }
  | {
      type: "lease_revoked";
      reason?: string;
    };

export interface ControlWsKey {
  type: "key_event" | "key";
  kind: "down" | "up" | "press";
  vk: number;
  text?: string;
  client_ref?: string;
}

export interface ControlWsShortcut {
  type: "shortcut_action";
  action: "f12" | "alt_f4" | "win_d";
  client_ref?: string;
}

export type ControlWsInbound =
  | { type: "pointer_move"; x: number; y: number }
  | { type: "mouse_click"; x: number; y: number; button?: "left" | "right"; client_ref?: string }
  | { type: "mouse_drag"; x: number; y: number; to_x: number; to_y: number }
  | { type: "mouse_wheel"; x: number; y: number; delta: number }
  | ControlWsKey
  | ControlWsShortcut
  | { type: "input_heartbeat" };

export async function getControlStatus(deviceId: number): Promise<ControlStatus> {
  const { data } = await client.get<ControlStatus>(`/v1/video/devices/${deviceId}/control/status`);
  return data;
}

export async function acquireControlLease(
  deviceId: number,
  scope: "console" | "view" | "stream" | "input" = "input",
  ttlSec?: number,
  sessionId?: string,
  channel?: "desktop" | "camera",
  esp32Journal = false
): Promise<ControlLease> {
  const { data } = await client.post<ControlLease>(`/v1/video/devices/${deviceId}/control/lease`, {
    scope,
    ttl_sec: ttlSec,
    session_id: sessionId,
    ...(esp32Journal ? { esp32_journal: true } : {}),
    channel,
  }, { _retry: true, timeout: 10000 } as AxiosRequestConfig);
  return data;
}

export async function changeControlScope(
  deviceId: number,
  scope: "stream" | "input",
  leaseId: string,
  streamInstanceId: string,
): Promise<ControlLease> {
  const { data } = await client.post<ControlLease>(`/v1/video/devices/${deviceId}/control/scope`, {
    scope, lease_id: leaseId, stream_instance_id: streamInstanceId,
  });
  return data;
}

export async function keepaliveControlLease(deviceId: number, leaseId: string, signal?: AbortSignal): Promise<void> {
  const pending = renewPortalLease(deviceId, leaseId, signal);
  if (pending) return pending;
  await client.post(`/v1/video/devices/${deviceId}/control/keepalive`, { lease_id: leaseId }, { signal, timeout: 8000 });
}

export async function releaseControlLease(
  deviceId: number,
  leaseId: string,
  destroyMountpoint = false
): Promise<void> {
  await client.delete(`/v1/video/devices/${deviceId}/control/lease/${leaseId}`, {
    params: destroyMountpoint ? { destroy_mountpoint: true } : undefined,
  });
}

export async function getDeviceInventory(
  deviceId: number,
  refresh = false,
  video?: { source_id: string; profile_id: string }
): Promise<DeviceInventory> {
  const { data } = await client.get<DeviceInventory>(`/v1/video/devices/${deviceId}/inventory`, {
    params: { refresh: refresh ? 1 : 0, ...(video ? { contract_version: 3, ...video } : {}) },
    ...(video ? { timeout: 45000 } : {}),
  });
  return data;
}

export async function startDeviceStream(
  deviceId: number,
  payload: {
    mode: "desktop" | "usb-camera" | "camera";
    source_id: string;
    profile?: string;
    lease_id?: string;
    codec_policy?: CodecPolicy;
    camera_admission_ticket?: string;
    browser_codecs?: { h264: boolean | null; h265: boolean | null; checked_at_ms: number; valid_until_ms: number };
  },
  qualityWriterKey?: string
): Promise<StreamStartResponse> {
  const { data } = await client.post<StreamStartResponse>(
    `/v1/video/devices/${deviceId}/stream/start`,
    payload,
    // No auth interceptor replay after an ambiguous accepted camera/desktop START.
    { _retry: true, timeout: payload.mode === "desktop" ? 120000 : 40000,
      ...(qualityWriterKey ? { headers: { "X-Video-Quality-Writer": qualityWriterKey } } : {}) } as AxiosRequestConfig
  );
  return data;
}

export async function stopDeviceStream(
  deviceId: number,
  leaseId?: string,
  destroyMountpoint = false
): Promise<StreamStopResponse> {
  const { data } = await client.post<StreamStopResponse>(
    `/v1/video/devices/${deviceId}/stream/stop`,
    {
      ...(leaseId ? { lease_id: leaseId } : {}),
      destroy_mountpoint: destroyMountpoint,
    }
  );
  return data;
}

export async function getDeviceStreamState(deviceId: number, channel?: "desktop" | "camera", signal?: AbortSignal): Promise<StreamStateResponse> {
  const { data } = await client.get<StreamStateResponse>(`/v1/video/devices/${deviceId}/stream/state`,
    { params: { contract_version: 3, channel }, ...(signal && { signal, timeout: 5000 }) });
  return data;
}

// The watch consumes presence and stream state together. Admission only needs presence.
export async function getVideoWatchSnapshot(deviceId: number, presenceOnly: boolean, channel?: "desktop" | "camera") {
  if (!presenceOnly) {
    const snapshot = await client.get<StreamStateResponse>(
      `/v1/video/devices/${deviceId}/stream/state`,
      { params: { contract_version: 3, watch: true, channel } },
    ).then(response => response.data).catch(() => null);
    if (snapshot?.agent) return snapshot;
    const control = await getControlStatus(deviceId).catch(() => null);
    if (snapshot || control) return { agent: control?.agent, stream: snapshot?.stream || control?.agent?.stream };
    return null;
  }
  const control = await getControlStatus(deviceId).catch(() => null);
  return control && { agent: control.agent, stream: control.agent.stream };
}

export async function sendControlEvent(
  deviceId: number,
  event:
    | { lease_id: string; type: "pointer_move"; x: number; y: number }
    | { lease_id: string; type: "mouse_click"; x: number; y: number; button?: "left" | "right"; client_ref?: string }
    | { lease_id: string; type: "key" | "key_event"; kind: "down" | "up" | "press"; vk: number; text?: string; client_ref?: string }
    | { lease_id: string; type: "shortcut_action"; action: "f12" | "alt_f4" | "win_d"; client_ref?: string }
): Promise<any> {
  const { data } = await client.post(`/v1/video/devices/${deviceId}/control/events`, event);
  return data;
}

export async function sendControlShortcut(
  deviceId: number,
  leaseId: string,
  action: "f12" | "alt_f4" | "win_d",
  clientRef?: string
): Promise<ClickResult> {
  const { data } = await client.post<ClickResult>(
    `/v1/video/devices/${deviceId}/control/events`,
    {
      lease_id: leaseId,
      type: "shortcut_action",
      action,
      client_ref: clientRef,
    }
  );
  return data;
}

export function getControlWsUrl(wsPath: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host;
  const path = wsPath.startsWith("/") ? wsPath : `/${wsPath}`;
  return `${proto}//${host}${path}`;
}

export interface RemoteSessionInfo {
  session_id: string;
  local_session_id?: number;
  terminal_id: number;
  sn: string;
  session_type: "console" | "video";
  state: "reserved" | "starting" | "active" | "stopping" | "closed" | "failed";
  mountpoint_id?: number | null;
  janus_ws?: string | null;
  pin?: string | null;
  lease_id?: string | null;
  ws_path?: string | null;
  ttl_sec?: number;
}

export async function startRemoteSession(params: {
  device_id: number;
  session_type: "console" | "video";
  operation_id?: string;
  correlation_id?: string;
  mode?: string;
  source_id?: string;
  profile?: string;
  start_terminal_stream?: boolean;
}): Promise<RemoteSessionInfo> {
  const { data } = await client.post<RemoteSessionInfo>(
    "/v1/remote-sessions/start",
    params
  );
  return data;
}

export async function stopRemoteSession(params: {
  device_id?: number;
  session_id?: string;
  reason?: string;
}): Promise<{ status: string; session_id?: string; state: string }> {
  const { data } = await client.post(
    "/v1/remote-sessions/stop",
    params
  );
  return data;
}

export async function getActiveRemoteSession(
  deviceId: number
): Promise<{
  active: boolean;
  session_id?: string;
  session_type?: string;
  state?: string;
  streaming?: boolean;
}> {
  const { data } = await client.get(
    `/v1/remote-sessions/devices/${deviceId}/active`
  );
  return data;
}
