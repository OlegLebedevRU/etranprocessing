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
                На нужном ПК проверьте подпись <strong>l4setup.exe</strong> перед запуском. Мастер скачает компоненты через интернет.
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
          После установки нажмите «Активировать сейчас». Если отложили этот шаг, откройте l4pin через меню «Пуск».
          <details style={{ marginTop: 14 }}>
            <summary style={{ cursor: "pointer", fontWeight: 500 }}>Куда ввести PIN при первом подключении</summary>
            <p>
              В Leo4 Certificate Installer укажите код в поле One-time PIN и нажмите Install certificate.
              Оставьте Force reissue выключенным. После сообщения Certificate installed нажмите Close.
            </p>
            <p>
              Даже на новом ПК может появиться Confirm certificate replacement. Проверьте, что список пуст
              (No terminal certificates found). Если сертификаты уже есть, остановитесь и обратитесь к администратору.
              Замена может удалить прежние сертификаты терминала.
            </p>
          </details>
          <details style={{ marginTop: 14 }}>
            <summary style={{ cursor: "pointer", fontWeight: 500 }}>Как проверить подпись и что означает «скачивается редко» в Edge</summary>
            <p>
              SmartScreen может предупредить о редкой загрузке даже при действительной подписи.
              Это предупреждение о репутации файла. Установка корневого сертификата его не снимает.
              Если загрузка приостановлена, попросите администратора проверить источник, SHA-256 и издателя.
              Не запускайте временный файл.
            </p>
            <p>
              В свойствах l4setup.exe откройте «Цифровые подписи». Проверьте издателя Leo4 Software Code Signing.
              Если подписи нет, она повреждена или издатель другой, не запускайте файл.
            </p>
            <p>
              Если Windows не доверяет центру сертификации, администратор может сверить отпечаток с поддержкой
              по независимому каналу и установить{" "}
              <a href="/leo4-signing-root.cer" download>корневой сертификат Leo4</a>.
              Это меняет доверие всего ПК. Затем проверьте подпись снова. Не обходите предупреждения SmartScreen.
            </p>
            <div style={{ overflowWrap: "anywhere" }}>
              SHA-256 корневого сертификата{" "}
              <code>47614A31BA32CDA8E389ADE576DB2878C4A7CB8E09AC4F4D1E8774D629AA9D25</code>
            </div>
          </details>
          <details style={{ marginTop: 10 }}>
            <summary style={{ cursor: "pointer", fontWeight: 500 }}>Антивирус блокирует установку или ПК остаётся офлайн</summary>
            <p>
              Проверьте интернет и системное время. Антивирус может заблокировать весь комплект L4 Tools,
              удалить отдельный файл или остановить службу даже после установки.
              Откройте «Безопасность Windows» → «Защита от вирусов и угроз» → «Журнал защиты»
              или проверьте журнал и карантин своего антивируса.
            </p>
            <p>
              Сообщите администратору или поддержке название антивируса, время, файл или службу и название обнаружения.
              Не отправляйте PIN и пароль. Не отключайте защиту, не исключайте всю папку и не восстанавливайте файлы до проверки.
            </p>
          </details>
        </>
      )}
    </Card>
  );
}
