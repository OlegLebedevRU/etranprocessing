"""First Windows device instructions, sent only after the owner has been created."""

from __future__ import annotations

import logging
from urllib.parse import urlsplit

from app.config import settings
from app.database import async_session
from app.services.email_service import send_email_with_logging

logger = logging.getLogger(__name__)


def _public_link(value: str) -> bool:
    try:
        parts = urlsplit(value)
        return bool(
            parts.scheme == "https"
            and parts.hostname
            and not parts.username
            and not parts.password
            and not parts.query
            and not parts.fragment
            and not any(c.isspace() for c in value)
        )
    except ValueError:
        return False


def first_pc_message(portal: str, installer: str) -> str:
    if not _public_link(portal):
        raise ValueError("Missing HTTPS portal")
    portal = portal.rstrip("/")
    download = (
        f"Установщик Windows из кабинета\n{installer}\n"
        if _public_link(installer) and installer.endswith("/l4setup.exe")
        else ""
    )
    return f"""Ваша учётная запись L4Desk готова.

Как подключить первый компьютер с Windows

1. Войдите в кабинет и откройте список терминалов.
{portal}/terminals
Нажмите «Подключить терминал», выберите Windows и укажите понятное имя ПК. Нажмите «Создать и получить PIN». Оставьте мастер открытым. Никому не передавайте код, даже поддержке.

2. На компьютере, который хотите подключить, скачайте l4setup.exe кнопкой «Скачать установщик». Устанавливайте агент только на ПК, которыми вы вправе управлять.
{download}Если скачивание компонентов недоступно и в мастере есть «Скачать полный ZIP», распакуйте весь архив в отдельную папку. Для активации нужен интернет.

Edge может предупредить, что файл «скачивается редко», даже при действительной подписи. Это предупреждение SmartScreen о репутации файла. Установка корневого сертификата его не снимает. Если загрузка приостановлена, попросите администратора проверить источник, SHA-256 и издателя. Не запускайте временный файл.

3. Проверьте файл перед запуском. Откройте «Свойства» → «Цифровые подписи». Ожидаемый издатель — Leo4 Software Code Signing. Если подписи нет, она повреждена или издатель другой, остановитесь и обратитесь в поддержку.

Если подпись есть, но Windows не доверяет центру сертификации, попросите администратора проверить цепочку и сверить SHA-256 корня с поддержкой по независимому каналу. Только после проверки администратор может установить публичный корневой сертификат Leo4 на подключаемом ПК. Это меняет доверие всего компьютера. Ссылка для администратора
{portal}/leo4-signing-root.cer
После этого снова проверьте подпись. При предупреждении SmartScreen или блокировке не обходите защиту.

4. Запустите проверенный l4setup.exe с правами администратора. В запросе Windows проверьте издателя Leo4 Software Code Signing. Нажмите «Установить». Дождитесь сообщения «Установлено • нужен PIN» и выберите «Активировать сейчас». Если отложили активацию, откройте l4pin через ярлык на рабочем столе или в меню «Пуск». Переустанавливать программу не нужно.

5. В окне Leo4 Certificate Installer введите PIN из кабинета в поле One-time PIN и нажмите Install certificate. Оставьте Force reissue выключенным. Срок кода указан в мастере. При истёкшем коде выберите «Сертификат и PIN» у того же терминала. Создавать второй терминал не нужно.

Даже при первой установке может появиться Confirm certificate replacement. Для нового ПК проверьте, что список пуст (No terminal certificates found). Если в списке уже есть сертификаты, остановитесь и обратитесь к администратору. Замена может удалить прежние сертификаты терминала. После сообщения Certificate installed нажмите Close.

6. В кабинете нажмите «Перейти к проверке подключения». Дождитесь статуса «Онлайн», выберите «Перейти к запуску сессии» → «Открыть видео» и нажмите на основной экран. На подключённом ПК должен быть открыт рабочий стол Windows. После проверки нажмите «Стоп».

Если компьютер остаётся офлайн
Проверьте интернет и время Windows. Антивирус может заблокировать установщик, отдельный компонент или службу L4 Tools даже после установки. Откройте «Безопасность Windows» → «Защита от вирусов и угроз» → «Журнал защиты» или журнал и карантин вашего антивируса. Передайте администратору или поддержке название защиты, время события, имя файла или службы и название обнаружения. Не отключайте защиту, не исключайте всю папку и не восстанавливайте файлы до проверки. Не отправляйте пароль, PIN или закрытые ключи.

Команда L4Desk"""


async def send_first_pc_guide(email: str, tenant_id: int, user_id: int) -> None:
    # Independent session: the registration transaction is already committed.
    try:
        message = first_pc_message(
            settings.email_frontend_url, settings.agent_release_url
        )
        async with async_session() as db:
            await send_email_with_logging(
                db,
                device_id="l4desk-welcome",
                recipients=[email],
                subject="L4Desk — как подключить первый компьютер с Windows",
                message=message,
                org_id=tenant_id,
                user_id=user_id,
            )
    except Exception as exc:  # noqa: BLE001 - a mail outage must not undo account creation
        logger.warning(
            "First PC guide failed for tenant %s (%s)", tenant_id, type(exc).__name__
        )
