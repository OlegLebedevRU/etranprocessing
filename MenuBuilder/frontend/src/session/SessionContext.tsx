import { attachPortalSocket } from "../utils/portalSocket";
import React, { createContext, useContext, useEffect, useState } from "react";
import { Button, Result } from "antd";
import { getMe, type UserInfo } from "../api/auth";
import { scheduleRefresh } from "../api/session";

export interface SessionContextType {
  user: UserInfo | null;
  loading: boolean;
  refreshUser: (forceFresh?: boolean) => Promise<UserInfo | null>;
  setUser: (user: UserInfo | null) => void;
}

const SessionContext = createContext<SessionContextType>({
  user: null,
  loading: true,
  refreshUser: async () => null,
  setUser: () => {},
});

export const SessionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<UserInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (user) return attachPortalSocket();
  }, [Boolean(user), user?.sub, user?.org_id, user?.session_id]);

  // Migration for legacy clients: clean up mb_token / mb_master_token from localStorage
  useEffect(() => {
    if (typeof window !== "undefined") {
      const transport = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
          ?.VITE_AUTH_TRANSPORT;
      if (transport !== "bearer") {
        localStorage.removeItem("mb_token");
        localStorage.removeItem("mb_master_token");
      }
    }
  }, []);

  const refreshUser = async (forceFresh = false): Promise<UserInfo | null> => {
    try {
      const data = await getMe(forceFresh);
      setUnavailable(false);
      setUser(data);
      if (data?.timezone) {
        localStorage.setItem("org_timezone", data.timezone);
      }
      // After a page reload nobody else schedules the silent refresh — do it from /auth/me
      if (data?.expires_at) {
        const remainingSec = Math.floor((Date.parse(data.expires_at) - Date.now()) / 1000);
        if (remainingSec > 0) {
          scheduleRefresh(remainingSec);
        }
      }
      return data;
    } catch (error) {
      const status = (error as {response?: {status?: number}})?.response?.status;
      setUnavailable(status === 502 || status === 503 || status === 504);
      setUser(null);
      return null;
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refreshUser();
  }, []);

  if (unavailable && !window.location.pathname.startsWith("/register")) {
    return <Result
      status="warning"
      title="Не удалось проверить сессию"
      subTitle="Сервис входа временно недоступен. Повторите проверку позже."
      extra={<Button type="primary" loading={loading} onClick={async () => {
        setLoading(true);
        const restored = await refreshUser(true);
        if (restored && window.location.pathname === "/login") {
          window.location.replace(restored.role_id === 5 ? "/terminals" : "/");
        }
      }}>Проверить снова</Button>}
    />;
  }

  return (
      <SessionContext.Provider value={{ user, loading, refreshUser, setUser }}>
        {children}
      </SessionContext.Provider>
  );
};

export const useSession = () => useContext(SessionContext);
