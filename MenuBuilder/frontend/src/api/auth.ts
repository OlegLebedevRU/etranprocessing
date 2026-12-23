import client from "./client";
import { invalidateCache, withCache } from "./cache";

export interface LoginResponse {
  access_token: string;
  refresh_token?: string | null;
  token_type: string;
  expires_in: number;
  refresh_expires_in?: number | null;
  master_token?: string | null;
  is_superuser?: boolean;
  role?: string;
  role_id?: number;
  org_id?: number | null;
  user_id?: number | null;
}

export interface UserInfo {
  user_id?: number | null;
  username: string;
  org_id?: number | null;
  role_id?: number;
  role?: string;
  is_superuser?: boolean;
  can_switch_org?: boolean;
  token_type?: string;
  is_impersonated?: boolean;
  org_name?: string | null;
  l4desk_pilot?: boolean;
  site_mode?: "classic" | "l4desk" | "both";
  default_site?: "classic" | "l4desk" | null;
  classic_licenses_enabled?: boolean;
  l4desk_licenses_enabled?: boolean;
  timezone?: string;
  expires_at?: string | null;
  full_name?: string | null;
  permissions?: string[];
  session_id?: string | null;
  sub?: string;
}

export async function login(username: string, password: string, captcha_token?: string): Promise<LoginResponse> {
  const { data } = await client.post<LoginResponse>("/auth/login", { username, password, captcha_token });
  return data;
}

export async function logout(): Promise<void> {
  try {
    await client.post("/auth/logout");
  } finally {
    invalidateCache();
    // Cookie transport: server clears HttpOnly cookies; only UI-side cache remains here
    localStorage.removeItem("org_timezone");
  }
}

export async function refreshAuthToken(): Promise<LoginResponse> {
  invalidateCache("auth_me");
  const { data } = await client.post<LoginResponse>("/auth/refresh");
  return data;
}

export async function getMe(forceFresh = false): Promise<UserInfo> {
  if (forceFresh) {
    invalidateCache("auth_me");
  }
  return withCache<UserInfo>(
    "auth_me",
    async () => {
      const { data } = await client.get<UserInfo>("/auth/me");
      if (data?.timezone) {
        localStorage.setItem("org_timezone", data.timezone);
      }
      return data;
    },
    60_000
  );
}

// -----------------------------------------------------------------------------
// L4Desk Public Self-Registration (L4D-05-MB)
// -----------------------------------------------------------------------------

export interface RegisterRequest {
  captcha_token?: string;
  email: string;
  password: string;
  terms_version?: string;
  timezone?: string;
  source?: string;
  return_url?: string;
}

export interface RegisterResponse {
  status: string;
  message: string;
  email?: string;
  return_url?: string;
}

export interface ConfirmRegistrationRequest {
  token: string;
  return_url?: string;
}

export interface ConfirmRegistrationResponse {
  status: string;
  message: string;
  tenant_id?: number | null;
  user_id?: number | null;
  email?: string | null;
  return_url?: string;
}

export interface ResendConfirmationRequest {
  captcha_token?: string;
  email: string;
  return_url?: string;
}

export interface RegistrationStatusResponse {
  enabled: boolean;
  terms_version: string;
  token_expire_hours: number;
}

export async function getRegistrationStatus(): Promise<RegistrationStatusResponse> {
  const { data } = await client.get<RegistrationStatusResponse>("/auth/register/status");
  return data;
}

export async function getCaptchaConfig() {
  const { data } = await client.get<{
    enabled: boolean; site_key: string; provider?: "native" | "smartcaptcha" | "off";
    challenge?: { question: string; token: string; expires_at: number };
  }>("/auth/captcha");
  return data;
}

export async function registerAccount(payload: RegisterRequest): Promise<RegisterResponse> {
  const { data } = await client.post<RegisterResponse>("/auth/register", payload);
  return data;
}

export async function confirmRegistration(
  payload: ConfirmRegistrationRequest
): Promise<ConfirmRegistrationResponse> {
  const { data } = await client.post<ConfirmRegistrationResponse>(
    "/auth/register/confirm",
    payload
  );
  return data;
}

export async function resendConfirmation(
  payload: ResendConfirmationRequest
): Promise<RegisterResponse> {
  const { data } = await client.post<RegisterResponse>("/auth/register/resend", payload);
  return data;
}
