import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Button, Card, Form, Input, Typography, message } from "antd";
import { UserOutlined, LockOutlined } from "@ant-design/icons";
import { getRegistrationStatus, login } from "../api/auth";
import { scheduleRefresh } from "../api/session";
import { useSession } from "../session/SessionContext";
import { AuthCaptcha } from "../components/AuthCaptcha";

const { Title, Text } = Typography;

export default function LoginPage() {
  const [loading, setLoading] = useState(false);
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [captchaAttempt, setCaptchaAttempt] = useState(0);
  const [registrationEnabled, setRegistrationEnabled] = useState(false);
  const navigate = useNavigate();
  const { refreshUser } = useSession();

  useEffect(() => {
    let mounted = true;
    async function checkReg() {
      try {
        const envFlag = (import.meta as unknown as { env?: Record<string, string | undefined> })
          .env?.VITE_L4DESK_REGISTRATION_ENABLED;
        if (envFlag === "true") {
          if (mounted) setRegistrationEnabled(true);
          return;
        }
        const res = await getRegistrationStatus();
        if (mounted) {
          setRegistrationEnabled(res.enabled);
        }
      } catch {
        // Ignore network errors on login page
      }
    }
    checkReg();
    return () => {
      mounted = false;
    };
  }, []);

  const onFinish = async (values: { username: string; password: string }) => {
    if (captchaToken === null || loading) return;
    setLoading(true);
    try {
      const result = await login(values.username, values.password, captchaToken);
      const authTransport = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_AUTH_TRANSPORT;
      if (authTransport === "bearer") {
        localStorage.setItem("mb_token", result.access_token);
      }
      const currentUser = await refreshUser(true);
      if (!currentUser) {
        message.error("Не удалось проверить сессию после входа. Повторите попытку позже.");
        return;
      }
      if (result.expires_in) {
        scheduleRefresh(result.expires_in);
      }
      message.success("Вход выполнен");
      navigate(currentUser?.role_id === 5 ? "/terminals" : "/", { replace: true });
    } catch (e: unknown) {
      const err = e as Error;
      message.error(err.message || "Ошибка авторизации");
    } finally {
      setCaptchaToken(null);
      setCaptchaAttempt(value => value + 1);
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        background: "#f6f7f9",
        padding: 16,
      }}
    >
      <Card
        style={{
          width: "100%",
          maxWidth: 380,
          boxShadow: "0 8px 28px rgba(15, 23, 42, 0.06)",
        }}
      >
        <div style={{ textAlign: "center", marginBottom: 24 }}>
          <div
            style={{
              width: 40,
              height: 40,
              margin: "0 auto 12px",
              borderRadius: 10,
              background: "#2563eb",
              color: "#fff",
              fontSize: 18,
              fontWeight: 700,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            P
          </div>
          <Title level={4} style={{ margin: 0 }}>
            PlaterraMonitoring
          </Title>
          <Text type="secondary" style={{ fontSize: 12 }}>
            Вход в личный кабинет
          </Text>
        </div>
        <Form onFinish={onFinish} autoComplete="off" size="large">
          <Form.Item
            name="username"
            rules={[{ required: true, message: "Введите логин" }]}
          >
            <Input prefix={<UserOutlined />} placeholder="Логин" />
          </Form.Item>
          <Form.Item
            name="password"
            rules={[{ required: true, message: "Введите пароль" }]}
          >
            <Input.Password prefix={<LockOutlined />} placeholder="Пароль" />
          </Form.Item>
          <Form.Item style={{ marginBottom: 0 }}>
            <AuthCaptcha key={captchaAttempt} onChange={setCaptchaToken} />
            <Button type="primary" htmlType="submit" loading={loading} disabled={captchaToken === null || loading} block>
              Войти
            </Button>
          </Form.Item>
          {registrationEnabled && (
            <div style={{ textAlign: "center", marginTop: 16 }}>
              <Text type="secondary" style={{ fontSize: 13 }}>
                Нет аккаунта?{" "}
                <Link to="/register" style={{ color: "#2563eb", fontWeight: 500 }}>
                  Регистрация в L4Desk
                </Link>
              </Text>
            </div>
          )}
        </Form>
      </Card>

      <div
        style={{
          width: "100%",
          maxWidth: 380,
          textAlign: "center",
          fontSize: 11,
          lineHeight: 1.6,
          color: "#a0a8b4",
        }}
      >
        ИП Лебедев О.В., ИНН 741104493519, ОГРНИП 321508100180662
      </div>
    </div>
  );
}
