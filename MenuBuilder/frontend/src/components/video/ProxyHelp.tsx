import { QuestionCircleOutlined } from "@ant-design/icons";
import { Button, Tooltip } from "antd";

export function ProxyHelp() {
  const host = window.location.host;
  return <Tooltip trigger={["hover", "focus", "click"]} title={<>
    <strong>Если трансляция или управление запаздывают</strong>
    <p>Если правила вашей сети разрешают прямое подключение, в Windows откройте
      «Параметры» → «Сеть и Интернет» → «Прокси-сервер» → ручная настройка → «Изменить».</p>
    Добавьте <strong>{host}</strong> в исключения через точку с запятой.
    Сохраните прежние записи. Для VPN проверьте раздельное туннелирование
    в его приложении или обратитесь к администратору. Перезапустите просмотр.
  </>}>
    <Button type="text" shape="circle" aria-label="Подключение через прокси или VPN"
      icon={<QuestionCircleOutlined />} />
  </Tooltip>;
}
