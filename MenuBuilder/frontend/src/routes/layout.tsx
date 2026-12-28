import { useEffect, useRef, useState } from "react";
import { Outlet, useNavigate, useLocation } from "react-router";
import { Badge, Layout, Menu, Button, Tooltip, Typography, theme, Grid } from "antd";
import {
  AppstoreOutlined,
  DashboardOutlined,
  FileTextOutlined,
  FolderOutlined,
  DollarOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  LogoutOutlined,
  ApiOutlined,
  RobotOutlined,
  ControlOutlined,
  ClusterOutlined,
  DesktopOutlined,
  SettingOutlined,
  VideoCameraOutlined,
  CodeOutlined,
  SwapOutlined,
} from "@ant-design/icons";
import { logout } from "../api/auth";
import { notifySessionEvent } from "../api/session";
import { useSession } from "../session/SessionContext";
import { OrgSwitcher } from "../components/OrgSwitcher";
import { PilotTime } from "../components/PilotTime";
import { isProfileAllowed, useNavigationProfile } from "../utils/navigationProfile";
import {
  PERMISSION_BILLING_VIEW,
  PERMISSION_MONITORING_VIEW,
  PERMISSION_SETTINGS_TERMINALS_VIEW,
  PERMISSION_VIDEO_VIEW,
  hasAnyReportPermission,
  hasPermission,
} from "../utils/permissions";

import { AdminDeviceEventsProvider, useAdminDeviceEvents } from "../components/AdminDeviceEventsContext";

const { Sider, Header, Content } = Layout;
const { Text } = Typography;

const NAV_ITEMS = [
  { key: "monitoring", icon: <DashboardOutlined />, label: "Мониторинг" },
  { key: "video", icon: <DesktopOutlined />, label: "Экран терминала" },
  { key: "console", icon: <CodeOutlined />, label: "Консоль" },
  { key: "files", icon: <FolderOutlined />, label: "Файлы" },
  { key: "menu", icon: <AppstoreOutlined />, label: "Управление меню" },
  { key: "reports", icon: <FileTextOutlined />, label: "Отчёты" },
  { key: "billing", icon: <DollarOutlined />, label: "Лицензии" },
  { key: "integrations", icon: <ApiOutlined />, label: "Интеграции" },
  { key: "settings", icon: <SettingOutlined />, label: "Настройки" },
];

const L4DESK_NAV_ITEMS = [
  { key: "terminals", icon: <DesktopOutlined />, label: "Устройства" },
  { key: "video", icon: <DesktopOutlined />, label: "Экран терминала" },
  { key: "console", icon: <CodeOutlined />, label: "Консоль" },
  { key: "files", icon: <FolderOutlined />, label: "Файлы" },
  { key: "settings", icon: <SettingOutlined />, label: "Настройки" },
  { key: "mcp", icon: <ApiOutlined />, label: "MCP" },
  { key: "licenses", icon: <DollarOutlined />, label: "Подписки" },
];

export default function AppLayout() {
  const { user } = useSession();
  return <AdminDeviceEventsProvider key={String(user?.username ?? "anonymous")} enabled={Boolean(user?.is_superuser)}><AppLayoutBody /></AdminDeviceEventsProvider>;
}

function AppLayoutBody() {
  const { count: newDeviceEvents } = useAdminDeviceEvents();
  const [collapsed, setCollapsed] = useState(() => ["video", "cameras"].includes(window.location.pathname.split("/")[1]));
  const { user, setUser } = useSession();
  const currentUser = user;
  const navigate = useNavigate();
  const location = useLocation();
  const isVideoRoute = location.pathname.split("/")[1] === "video";
  const isCameraRoute = location.pathname.split("/")[1] === "cameras";
  const cameraNavigation = useRef<{ previous: boolean; active: boolean }>({ previous: false, active: false });
  useEffect(() => {
    if (isCameraRoute && !cameraNavigation.current.active) {
      cameraNavigation.current = { previous: collapsed, active: true };
      setCollapsed(true);
    } else if (!isCameraRoute && cameraNavigation.current.active) {
      setCollapsed(isVideoRoute || cameraNavigation.current.previous);
      cameraNavigation.current.active = false;
    } else if (isVideoRoute) setCollapsed(true);
  }, [isVideoRoute, isCameraRoute]);
  const { token } = theme.useToken();
  const screens = Grid.useBreakpoint();
  const isXs = screens.xs;

  const isSuperuser = Boolean(currentUser?.is_superuser);
  const isRole4 = currentUser?.role_id === 4;

  const isPlatformMode = Boolean(isSuperuser && currentUser?.org_id === 0);
  const [navProfile, setNavProfile] = useNavigationProfile(currentUser);
  const canSwitchProfile = isProfileAllowed(currentUser, "classic") && isProfileAllowed(currentUser, "l4desk");

  let navItems;
  if (isPlatformMode) {
    navItems = [
      {
        key: "devices",
        icon: <ClusterOutlined />,
        label: "Управление устройствами",
      },
      {
        key: "video",
        icon: <DesktopOutlined />,
        label: "Экран терминала",
      },
      {
        key: "settings",
        icon: <SettingOutlined />,
        label: "Настройки",
      },
      {
        key: "admin",
        icon: <ControlOutlined />,
        label: "Администрирование",
      },
    ];
  } else if (navProfile === "l4desk") {
    navItems = isRole4
      ? (hasPermission(currentUser, PERMISSION_VIDEO_VIEW) ? [L4DESK_NAV_ITEMS[1]] : [])
      : L4DESK_NAV_ITEMS.filter(item =>
          item.key !== "licenses" || currentUser?.l4desk_licenses_enabled !== false
        );
  } else if (isRole4) {
    navItems = [];
    if (hasPermission(currentUser, PERMISSION_MONITORING_VIEW)) {
      navItems.push({ key: "monitoring", icon: <DashboardOutlined />, label: "Мониторинг" });
    }
    navItems.push({ key: "video", icon: <DesktopOutlined />, label: "Экран терминала" });
    if (hasAnyReportPermission(currentUser)) {
      navItems.push({ key: "reports", icon: <FileTextOutlined />, label: "Отчёты" });
    }
    if (currentUser?.classic_licenses_enabled !== false && hasPermission(currentUser, PERMISSION_BILLING_VIEW)) {
      navItems.push({ key: "billing", icon: <DollarOutlined />, label: "Лицензии" });
    }
    if (hasPermission(currentUser, PERMISSION_SETTINGS_TERMINALS_VIEW)) {
      navItems.push({ key: "settings", icon: <SettingOutlined />, label: "Настройки" });
    }
  } else {
    navItems = [
      ...NAV_ITEMS,
      ...([1, 3].includes(currentUser?.role_id ?? -1)
        ? [{ key: "mcp", icon: <ApiOutlined />, label: "MCP" }]
        : []),
      ...(isSuperuser
        ? [
            {
              key: "devices",
              icon: <ClusterOutlined />,
              label: "Управление устройствами",
            },
            {
              key: "admin",
              icon: <ControlOutlined />,
              label: "Администрирование",
            },
          ]
        : []),
    ];
    if (currentUser?.classic_licenses_enabled === false) {
      navItems = navItems.filter(item => item.key !== "billing");
    }
  }

  if (!isPlatformMode && [1, 3, 5].includes(currentUser?.role_id ?? 0)) {
    navItems = [...navItems];
    navItems.splice(1, 0, { key: "assistant", icon: <RobotOutlined />, label: "AI Assistant" });
  }

  if (isSuperuser && !navItems.some(item => item.key === "admin")) {
    navItems.push({ key: "admin", icon: <ControlOutlined />, label: "Администрирование" });
  }

  navItems = navItems.filter(item => item.key !== "monitoring" || hasPermission(currentUser, PERMISSION_MONITORING_VIEW));
  if (hasPermission(currentUser, PERMISSION_VIDEO_VIEW)) {
    const index = navItems.findIndex(item => item.key === "video");
    navItems.splice(index < 0 ? navItems.length : index + 1, 0,
      { key: "cameras", icon: <VideoCameraOutlined />, label: "IP-камеры" });
  }
  const defaultSegment = navProfile === "l4desk" ? (isRole4 ? "video" : "terminals") : (isPlatformMode ? "admin" : "monitoring");
  const rawSegment = location.pathname.split("/")[1];
  const segment = rawSegment || defaultSegment;
  const selectedKey = navItems.some((i) => i.key === segment)
    ? segment
    : defaultSegment;

  return (
    <Layout style={{ minHeight: "100vh" }}>
      <Sider
        collapsible
        collapsed={collapsed}
        onCollapse={(next, type) => setCollapsed(type === "responsive" ? next || isVideoRoute || isCameraRoute : next)}
        theme="light"
        width={196}
        collapsedWidth={56}
        breakpoint="lg"
        onBreakpoint={(broken) => setCollapsed(broken || isVideoRoute || isCameraRoute)}
        trigger={null}
        style={{
          borderInlineEnd: `1px solid ${token.colorBorderSecondary}`,
          position: "sticky",
          top: 0,
          height: "100vh",
          overflowY: "auto",
          zIndex: 100,
        }}
      >
        <div
          style={{
            height: 48,
            display: "flex",
            alignItems: "center",
            gap: 8,
            justifyContent: collapsed ? "center" : "flex-start",
            padding: collapsed ? 0 : "0 16px",
            whiteSpace: "nowrap",
            overflow: "hidden",
          }}
        >
          <span
            style={{
              width: 22,
              height: 22,
              flex: "0 0 22px",
              borderRadius: 6,
              background: token.colorPrimary,
              color: "#fff",
              fontSize: 11,
              fontWeight: 700,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {navProfile === "l4desk" ? "L" : "P"}
          </span>
          {!collapsed && (
            <Text
              strong
              style={{ fontSize: 14, letterSpacing: -0.2 }}
              ellipsis
            >
              {navProfile === "l4desk" ? "L4Desk" : "PlaterraMonitoring"}
            </Text>
          )}
        </div>
        <Menu
          theme="light"
          mode="inline"
          selectedKeys={[selectedKey]}
          onClick={({ key }) => {
            if (key === "settings") {
              if (navProfile === "l4desk") {
                navigate("/settings/profile");
              } else if (isRole4) {
                navigate("/settings/terminals");
              } else {
                navigate("/settings/profile");
              }
            } else {
              navigate(`/${key}`);
            }
          }}
          items={navItems.map(item => item.key === "admin" ? { ...item, icon: <Badge count={newDeviceEvents} overflowCount={99} size="small"><ControlOutlined /></Badge> } : item)}
          style={{ borderInlineEnd: "none", paddingInline: 6 }}
        />
      </Sider>
      <Layout>
        <Header
          style={{
            padding: isXs ? "0 8px" : "0 16px",
            overflowX: isXs && segment === "assistant" ? "auto" : undefined,
            background: token.colorBgContainer,
            display: "flex",
            alignItems: "center",
            borderBottom: `1px solid ${token.colorBorderSecondary}`,
            height: 48,
            lineHeight: "48px",
            position: "sticky",
            top: 0,
            zIndex: 10,
          }}
        >
          <Button
            type="text"
            size="small"
            icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            aria-label={collapsed ? "Развернуть разделы" : "Свернуть разделы"}
            onClick={() => setCollapsed((v) => !v)}
          />
          <Text strong style={{ marginLeft: isXs ? 6 : 12, fontSize: isXs ? 13 : 14 }} ellipsis>
            {navItems.find((i) => i.key === selectedKey)?.label}
          </Text>
          <div
            style={{
              marginLeft: "auto",
              display: "flex",
              alignItems: "center",
              gap: isXs ? 6 : 12,
            }}
          >
            {!isCameraRoute && currentUser?.l4desk_pilot && navProfile === "l4desk" &&
              <PilotTime key={`${currentUser.user_id}:${currentUser.org_id}:${currentUser.session_id}`} />}
            {/* Profile switcher for admins / testing smoke */}
            {canSwitchProfile && (isSuperuser || currentUser?.role_id === 1 || currentUser?.role_id === 2 || currentUser?.role_id === 3 || currentUser?.role_id === 4 || currentUser?.role_id === 5) && (
              <Tooltip title={`Переключить профиль навигации (активен: ${navProfile === "l4desk" ? "L4Desk" : "Platerra"})`}>
                <Button
                  size="small"
                  icon={<SwapOutlined />}
                  onClick={() => setNavProfile(navProfile === "l4desk" ? "classic" : "l4desk")}
                >
                  {!isXs && (navProfile === "l4desk" ? "L4Desk" : "Classic")}
                </Button>
              </Tooltip>
            )}
            <OrgSwitcher currentUser={currentUser} />
            {!isXs && (
              <Text type="secondary" style={{ fontSize: 13 }} ellipsis>
                {currentUser?.username || "Пользователь"}
              </Text>
            )}
            <Tooltip title="Выйти" mouseEnterDelay={0.3}>
              <Button
                type="text"
                size="small"
                icon={<LogoutOutlined />}
                onClick={async () => {
                  notifySessionEvent({ type: "logout" });
                  await logout();
                  setUser(null);
                  window.location.href = "/login";
                }}
              />
            </Tooltip>
          </div>
        </Header>
        <Content style={{ padding: isCameraRoute ? 6 : isVideoRoute ? 8 : isXs ? 8 : 16 }}>
          {isPlatformMode &&
          ["monitoring", "menu", "reports", "billing", "integrations", "licenses", "console", "assistant", "mcp"].includes(segment) ? (
            <div
              style={{
                textAlign: "center",
                padding: "48px 16px",
                background: token.colorBgContainer,
                borderRadius: 8,
              }}
            >
              <Typography.Title level={4}>Выберите организацию</Typography.Title>
              <Typography.Text type="secondary">
                Вы находитесь в платформенном контексте. Для доступа к тенантным разделам выберите организацию в переключателе сверху.
              </Typography.Text>
            </div>
          ) : (
            <Outlet context={navProfile} />
          )}
        </Content>
      </Layout>
    </Layout>
  );
}
