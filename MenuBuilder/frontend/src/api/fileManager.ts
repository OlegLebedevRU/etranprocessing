import client from "./client";

export interface FmReadiness {
  request_id?: string;
  capabilities?: string[];
  state: string; write_available?: boolean; compatible: boolean; available: boolean; mqtt_available: boolean;
  agent_version?: string; protocol_version?: number; last_seen_at?: string;
  valid_until?: string; server_time: string; missing_capabilities: string[];
}
export interface FmEntry { name: string; directory: boolean; size_bytes: number }
export interface FmOperation {
  id: string; lease_id: string; kind: string; state: string; path: string;
  error_code?: string; expires_at: string; entries: FmEntry[];
  size_bytes?: number; sha256?: string; roots?: string[];
  applied_expires_at?: string;
  offset?: number; has_more?: boolean;
}
export interface FmGrant { url: string; headers: Record<string,string>; size_bytes: number; sha256: string }
export const MAX_FM_BYTES = 64 * 1024 * 1024;

export function fmApi(device: number, view: string, signal?: AbortSignal) {
  const base = `/file-manager/v1/devices/${device}`;
  const options = { headers: { "X-FM-View-Id": view }, signal, timeout: 10000 };
  return {
    device,
    readiness: async () => (await client.get<FmReadiness>(`${base}/readiness`, options)).data,
    probe: async (request_id: string) => (await client.post<FmReadiness>(`${base}/readiness-probes`, {request_id}, {...options, timeout: 20000})).data,
    start: async (readiness_probe_id?: string) => (await client.post<{ lease_id: string; expires_at: string }>(`${base}/sessions`, {readiness_probe_id}, options)).data,
    navigate: async (lease: string, path: string, offset = 0) =>
      (await client.post<FmOperation>(`${base}/sessions/${lease}/navigation`, {path, offset}, options)).data,
    status: async (id: string, scope = signal) => (await client.get<FmOperation>(`${base}/operations/${id}`, { ...options, signal: scope })).data,
    create: async (lease_id: string, kind: "upload" | "download", path: string) =>
      (await client.post<FmOperation>(`${base}/operations`, { id: crypto.randomUUID(), lease_id, kind, path }, options)).data,
    signal: async (lease: string, action: "renew" | "stop" | "cancel", operation_id?: string) =>
      (await client.post(`${base}/sessions/${lease}/signals`, { action, operation_id }, options)).data as { expires_at: string; retry_after_sec?: number },
    manifest: async (id: string, size_bytes: number, sha256: string) =>
      (await client.post<FmGrant>(`${base}/operations/${id}/manifest`, { size_bytes, sha256 }, options)).data,
    sourceComplete: async (id: string) => (await client.post(`${base}/operations/${id}/source-complete`, {}, options)).data,
    download: async (id: string) => (await client.get<FmGrant>(`${base}/operations/${id}/download`, options)).data,
    received: async (id: string, size_bytes: number, sha256: string) =>
      (await client.post(`${base}/operations/${id}/received`, { size_bytes, sha256 }, options)).data,
  };
}

export const fmReason: Record<string,string> = {
  unchecked: "Проверка при подключении",
  storage_unavailable: "Хранилище файлов не настроено", policy_unconfigured: "Каталоги FM не настроены",
  ready: "Агент готов", not_registered: "Агент FM ещё не зарегистрирован",
  offline: "Нет свежего ответа агента", incompatible: "Требуется обновление агента",
  filesystem_unavailable: "Файловая подсистема пока не готова", disabled: "Терминал отключён",
  certificate_changed: "Ожидается регистрация нового сертификата", mqtt_unavailable: "Сервис агента недоступен по MQTT",
};

export function fmError(error: unknown): string {
  const detail = (error as { response?: { data?: { detail?: { code?: string; scope?: string } } } })?.response?.data?.detail;
  if (detail?.code === "fm_start_failed") return "Не удалось начать сеанс FM. Команды работы с файлами не выполнялись. Дождитесь освобождения терминала и повторите.";
  if (detail?.code === "pilot_time_exhausted") return "Нажмите «Продлить», чтобы продолжить бесплатно.";
  if (detail?.code === "lease_taken") return detail.scope === "files" ? "Терминал занят файловым менеджером или ожидает безопасного завершения предыдущего сеанса." : `Терминал занят: ${detail.scope === "console" ? "консоль" : "видео или удалённое управление"}. Завершите другой сеанс.`;
  if (detail?.code === "fm_commit_outcome_unknown" || detail?.code === "fm_transfer_busy_or_commit_unknown") return "Результат записи пока неизвестен. Проверьте файл после восстановления связи.";
  const code = detail?.code || (error instanceof Error ? error.message : "");
  if (code === "fm_probe_timeout") return "Агент не ответил на проверку готовности. Проверьте связь и версию L4Con, затем повторите вручную.";
  if (code === "fm_probe_busy") return "Проверка терминала уже выполняется. Повторите после её завершения.";
  if (["fm_path_denied", "fm_path_or_session_failed", "fm_control_or_path_failed"].includes(code)) return "Не удалось открыть путь или подтвердить операцию на терминале. Сеанс завершается; проверьте доступность каталога и права пользователя.";
  if (code === "fm_user_unavailable") return "На терминале нет доступного обычного пользователя рабочего стола.";
  if (code === "fm_ack_timeout") return "Агент не подтвердил выполнение вовремя. Операция остановлена, сеанс завершается.";
  return "Операция остановлена: не удалось подтвердить доставку или целостность. Проверьте состояние файла и начните заново.";
}

export function fmRetryAfter(error: unknown): number {
  const seconds = (error as { response?: { data?: { detail?: { retry_after_sec?: number } } } })?.response?.data?.detail?.retry_after_sec;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? Math.min(95, Math.ceil(seconds)) : 0;
}

// The signed S3 URL receives no portal credentials or auth interceptors.
export async function fmStorage(grant: FmGrant, signal: AbortSignal, body?: File): Promise<Response> {
  if (new URL(grant.url).protocol !== "https:") throw new Error("HTTPS storage required");
  const response = await fetch(grant.url, { method: body ? "PUT" : "GET", headers: grant.headers,
    body, signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
  if (!response.ok) throw new Error("Storage transfer failed");
  return response;
}
