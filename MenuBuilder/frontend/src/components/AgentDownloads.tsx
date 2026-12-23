import { DownloadOutlined, FileZipOutlined } from "@ant-design/icons";
import { Button, Card, Typography } from "antd";
import type { TerminalOnboardResponse } from "../api/settings";

type Installer = Pick<TerminalOnboardResponse, "sys" | "agent_version" | "agent_release_url">;

// Offline kits are published separately. Never offer an unverified kit for another release.
const registry = "https://l4tools-generic.ar.cloud.ru";
const kitVersion = "1.13.73";
const kitUrl = `${registry}/l4tools-offline/${kitVersion}/l4tools-${kitVersion}-offline.zip`;

export default function AgentDownloads({ terminal }: { terminal: Installer }) {
  const { sys, agent_version: version, agent_release_url: url } = terminal;
  if (sys && sys !== "windows") {
    return (
      <Typography.Paragraph>
        Выбрана платформа {sys}. Используйте PIN в клиенте для этой платформы.
        Установщик Windows для неё не подходит.
      </Typography.Paragraph>
    );
  }

  const hasKit = version === kitVersion && url === `${registry}/l4tools/${version}/l4setup.exe`;
  return (
    <Card size="small" style={{ marginBottom: 16 }}>
      <Typography.Text strong>L4 Tools для Windows · {version}</Typography.Text>
      {!url ? (
        <div>Ссылка на скачивание пока не опубликована.</div>
      ) : (
        <>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 210px), 1fr))",
              gap: 16,
              marginBlock: 12,
            }}
          >
            <div>
              <Button block type="primary" icon={<DownloadOutlined />} href={url}
                target="_blank" rel="noopener noreferrer">
                Скачать установщик
              </Button>
              <div style={{ marginTop: 6 }}>
                Запустите <strong>l4setup.exe</strong> на нужном ПК. Мастер скачает компоненты через интернет.
              </div>
            </div>
            {hasKit && (
              <div>
                <Button block icon={<FileZipOutlined />} href={kitUrl}
                  target="_blank" rel="noopener noreferrer">
                  Скачать полный ZIP
                </Button>
                <div style={{ marginTop: 6 }}>
                  Установка без интернета. Распакуйте <strong>весь архив</strong> в отдельную папку
                  и запустите из неё <strong>l4setup.exe</strong>.
                </div>
                <Typography.Text type="secondary">61,6 МБ · x86 и x64 · </Typography.Text>
                <Typography.Link href={`${kitUrl}.sha256`} target="_blank" rel="noopener noreferrer">
                  SHA-256
                </Typography.Link>
              </div>
            )}
          </div>
          <Typography.Text strong>Для активации нужен интернет.</Typography.Text>{" "}
          Подключите ПК к сети и введите PIN в окне активации. Если отложили этот шаг, откройте l4pin позже.
        </>
      )}
    </Card>
  );
}
