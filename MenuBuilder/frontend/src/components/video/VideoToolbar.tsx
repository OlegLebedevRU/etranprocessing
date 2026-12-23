import { useState } from "react";
import type { ReactNode } from "react";
import { Button, Popover, Segmented, Select, Tooltip, Typography } from "antd";
import { useCameraTools } from "./CameraToolsContext";
import {
  AppstoreOutlined,
  WarningOutlined,
  PauseOutlined,
  FullscreenOutlined,
  ReloadOutlined,
  SwapOutlined,
  PlayCircleOutlined,
  StopOutlined,
  SettingOutlined,
  VideoCameraOutlined,
  InfoCircleOutlined,
} from "@ant-design/icons";
import type { DeviceListItem } from "../../api/devices";
import type { CodecPolicy, DeviceInventory } from "../../api/video";
import {
  RemoteControlPanel,
  type RemoteControlPanelProps,
} from "./RemoteControlPanel";
import type { StreamStage } from "./StreamControls";
import "./video-toolbar.css";
import { ProxyHelp } from "./ProxyHelp";
import { videoErrorMessage } from "../../utils/videoErrors";

interface VideoToolbarProps {
  device: DeviceListItem;
  name?: string;
  address?: string;
  settingsOnly?: boolean;
  inventory: DeviceInventory | null;
  source: string;
  profile: string;
  codecPolicy?: CodecPolicy;
  onCodecPolicy?: (value: CodecPolicy) => void;
  activeCodec?: string;
  onProfile: (value: string) => void;
  loadingInventory: boolean;
  onRefresh: () => void;
  onSelectTerminal: () => void;
  stage: StreamStage;
  active: boolean;
  freshFrames: boolean;
  statusText: string;
  sourceLabel?: string;
  resolution: string;
  operator: boolean;
  onStart: () => void;
  onStop: () => void;
  control: RemoteControlPanelProps;
  displayMode: "fit" | "native";
  onDisplayMode: (value: "fit" | "native") => void;
  onFullscreen: () => void;
  cameraOnly?: boolean;
  settingsBusy?: boolean;
  cameraStartReady?: boolean;
  metrics?: ReactNode;
  qualityReduced: boolean;
  onWall?: () => void;
  treeToggle?: ReactNode;
  onSources: () => void;
  wallBusy?: boolean;
  pointerPaused: boolean;
  onPausePointer: () => void;
  geometryKnown: boolean;
}

export function VideoToolbar(props: VideoToolbarProps) {
  const camera = useCameraTools();
  const [statusOpen, setStatusOpen] = useState(false);
  const [statusPinned, setStatusPinned] = useState(false);
  const { device, inventory, active, stage, operator, freshFrames } = props;
  const hasSources = !!(
    inventory?.displays.length || inventory?.cameras.length
  );
  const running = active && stage === "running";
  const live = running && freshFrames;
  const status = live
    ? "В эфире"
    : running
      ? "Ожидание кадров"
      : stage === "starting"
        ? props.statusText || "Подключение…"
        : stage === "stopping"
          ? "Остановка…"
          : stage === "failed"
            ? "Ошибка"
            : "Не запущена";
  const input = props.control.rcStatus === "active" && !props.cameraOnly;
  const warning = input && !props.geometryKnown ? "Геометрия экрана не подтверждена. Управление мышью приостановлено."
    : running && props.qualityReduced ? "Качество временно снижено для уменьшения задержки" : "";
  const settings = (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 12, width: 250 }}
    >
      <label>
        Качество{" "}
        <Select
          aria-label="Выбор качества трансляции"
          value={props.profile}
          onChange={props.onProfile}
          disabled={active || stage === "starting" || stage === "stopping"}
          options={[
            { label: "Medium", value: "low" },
            { label: "HD", value: "default" },
          ]}
          style={{ width: "100%" }}
        />
      </label>
      <Typography.Text type="secondary">
        {props.cameraOnly ? "Medium и HD — политики качества; камера может использовать один подтверждённый исходный формат для обеих." : "Medium — умеренный трафик; HD — выше детализация. Формат задаёт источник."}
      </Typography.Text>
      {operator && <label>
        Кодек общего потока
        <Select<CodecPolicy>
          aria-label="Кодек общего потока"
          value={props.codecPolicy || "auto"}
          onChange={props.onCodecPolicy}
          disabled={active || stage === "starting" || stage === "stopping"}
          style={{ width: "100%" }}
          options={[
            { value: "auto", label: props.cameraOnly ? "Auto · H.265 приоритет" : "Auto" },
            { value: "h264", label: "H.264" },
            { value: "h265", label: "H.265", disabled: !props.cameraOnly && !inventory?.video_codecs?.hevc_available },
          ]}
        />
        {props.cameraOnly && <Typography.Text type="secondary">Совместимость камеры и браузера проверяется перед запуском.</Typography.Text>}
        {!props.cameraOnly && !inventory?.video_codecs?.hevc_available && <Typography.Text type="secondary">
          {videoErrorMessage(inventory?.video_codecs?.reason_code)
            || `H.265 недоступен: ${inventory?.video_codecs?.reason_code || "capability_unavailable"}`}
        </Typography.Text>}
      </label>}
      {props.activeCodec && <Typography.Text>Общий поток: {props.activeCodec === "h265" ? "H.265" : "H.264"}</Typography.Text>}
      <label>
        Масштаб{" "}
        <Segmented
          aria-label="Масштаб видео в браузере"
          value={
            props.control.rcStatus === "active" ? "fit" : props.displayMode
          }
          onChange={(value) => props.onDisplayMode(value as "fit" | "native")}
          options={[
            { label: "Вписать", value: "fit" },
            {
              label: "Исходный размер",
              value: "native",
              disabled: props.control.rcStatus === "active",
            },
          ]}
        />
      </label>
      <Button
        icon={<ReloadOutlined />}
        loading={props.loadingInventory}
        onClick={props.onRefresh}
      >
        Обновить источники и статус
      </Button>
      <Typography.Text type="secondary" copyable={{ text: device.sn }}>
        SN: {device.sn}
      </Typography.Text>
      {props.address && <Typography.Text>{props.address}</Typography.Text>}
    </div>
  );
  if (props.settingsOnly) return <Popover trigger="click" placement="bottomLeft" content={settings}>
    <Button aria-label="Настройки видео" icon={<SettingOutlined />}>Настройки видео</Button>
  </Popover>;
  return (
    <div
      className="video-toolbar media-toolbar"
      role="toolbar"
      aria-label="Управление видеотрансляцией"
    >
      <div className="video-toolbar-context">
        {props.treeToggle}
        <Button
          aria-label={props.cameraOnly ? "Выбрать камеру" : "Сменить терминал"}
          type="default"
          icon={props.cameraOnly ? <VideoCameraOutlined /> : <SwapOutlined />}
          onClick={props.onSelectTerminal}
        >
          <span className="camera-picker-label">{props.cameraOnly ? "Камеры" : "Экраны"}</span>
        </Button>
        <Tooltip
          title={[props.name, props.address, device.sn, !props.cameraOnly && (active ? "Остановить трансляцию и выбрать другой источник" : "Выбрать источник")]
            .filter(Boolean)
            .join(" · ")}
        >
          <button type="button" className="video-terminal-label" disabled={props.cameraOnly} onClick={props.onSources}
            aria-label={props.cameraOnly ? "Камера № " + device.device_id : "Выбрать источник"}>
            № {device.device_id}
            {props.name ? ` · ${props.name}` : ""}
            {!props.cameraOnly && props.sourceLabel && <small>{props.sourceLabel}</small>}
          </button>
        </Tooltip>
      </div>
      <div className="video-toolbar-actions">
        {props.onWall && <Button icon={<AppstoreOutlined />} aria-label="Видеостена" disabled={props.wallBusy}
          onClick={props.onWall}><span className="camera-picker-label">Видеостена</span></Button>}
        <ProxyHelp />
          <Tooltip
            title={
              !active && device.status !== "online"
                ? "Терминал оффлайн"
                : !active && props.cameraOnly && props.cameraStartReady === false
                  ? "Источник камеры пока не подтверждён"
                  : !active && !hasSources
                  ? "Нет доступных источников"
                  : undefined
            }
          >
            <span>
              <Button
                aria-label={
                  stage === "starting" ? "Отменить запуск" : props.cameraOnly || !operator ? active ? "Остановить просмотр" : "Начать просмотр" : active ? "Остановить трансляцию" : "Запустить трансляцию"
                }
                type="primary"
                danger={active}
                icon={active ? <StopOutlined /> : <PlayCircleOutlined />}
                loading={stage === "stopping"}
                disabled={
                  stage !== "starting" && !active && (device.status !== "online" || !hasSources || !!props.settingsBusy || props.cameraOnly && props.cameraStartReady === false)
                }
                onClick={active || stage === "starting" ? props.onStop : props.onStart}
              >
                <span className="camera-play-label">{stage === "starting" ? props.cameraOnly ? "Отмена" : "Отменить запуск" : props.cameraOnly || !operator ? active ? "Стоп" : "Смотреть" : active ? "Стоп" : "Запустить"}</span>
              </Button>
            </span>
          </Tooltip>
        {props.cameraOnly && camera?.tools}
        <Popover destroyOnHidden placement="bottomRight" trigger={["hover", "focus"]} open={statusOpen || statusPinned}
          onOpenChange={setStatusOpen} content={<div className="camera-status-content">
            {warning && <strong style={{ color: "var(--ant-color-warning-text, #ad6800)" }}>{warning}</strong>}
            <div>{[props.statusText, props.sourceLabel, props.resolution].filter(Boolean).join(" · ")}</div>
            {input && <div>Щёлкните по видео для ввода с клавиатуры. F8 удерживает и отпускает курсор.</div>}
            {props.cameraOnly && camera?.summary}
            {props.metrics && <div className="camera-status-metrics">{props.metrics}</div>}
          </div>}>
          <button type="button" aria-label={props.cameraOnly ? "Состояние камеры и потока" : "Состояние экрана и потока"}
            aria-expanded={statusOpen || statusPinned} data-warning={!!warning}
            className={`video-stream-status ${live ? "live" : running || stage === "starting" ? "waiting" : stage === "failed" ? "failed" : ""}`}
            onClick={() => { setStatusPinned(!statusPinned); setStatusOpen(!statusPinned); }}
            onBlur={() => setStatusPinned(false)}
            onKeyDown={e => { if (e.key === "Escape") { setStatusPinned(false); setStatusOpen(false); e.currentTarget.blur(); } }}>
            <span className="video-status-dot" /><span role="status">{live && props.qualityReduced ? "Качество ↓" : status}<span className="video-sr">{warning}</span></span>
            {warning ? <WarningOutlined /> : <InfoCircleOutlined />}
          </button>
        </Popover>
        {input && <Tooltip title={props.pointerPaused ? "Возобновить ввод · F8" : "Удержать курсор · F8"}>
          <Button aria-label="Удержать курсор" aria-pressed={props.pointerPaused} icon={<PauseOutlined />}
            type={props.pointerPaused ? "primary" : "default"} onClick={props.onPausePointer} />
        </Tooltip>}
        {operator && !props.cameraOnly && <RemoteControlPanel {...props.control} compact />}
        {!props.cameraOnly && <Popover trigger="click" placement="bottomRight" content={settings}>
          <Button aria-label="Настройки видео" icon={<SettingOutlined />} />
        </Popover>}
        <Tooltip title="Во весь экран">
          <Button
            aria-label="Полноэкранный режим видео"
            icon={<FullscreenOutlined />}
            disabled={!active}
            onClick={props.onFullscreen}
          />
        </Tooltip>
      </div>
    </div>
  );
}
