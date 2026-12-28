# Changelog — ProcessingBackend

## Unreleased — устойчивость при недоступности PostgreSQL

- Миграция 040 добавляет таблицу диалогов и фактического использования модели для AI Assistant в MenuBuilder. Существующие платежи и начисления не меняются.
- Основной пул ограничивает ожидание соединения и команд. Повторяется только установка соединения. Готовность БД проверяется через `GET /api/ready`, прежний `/api/health` проверяет процесс.
- При временном отказе БД платёжный маршрут возвращает HTTP 503 и XML с `Result=ERROR`. Терминал может повторить запрос с прежним `PaymExtId`. Параллельные повторы синхронизируются до проверки платежа. Платёж, баланс и отметка последнего платежа фиксируются одной транзакцией.

## Unreleased — пилот L4Desk

### Changed

- Для зарегистрированных терминалов организаций L4Desk доступ через LEO4PROXY в пилоте не зависит от оплаченного срока. Сохраняются проверки привязки, активации, удаления и отключения. Данные подписок не меняются.
- Настройка `L4DESK_PILOT_ENABLED` по умолчанию включена и должна совпадать с MenuBuilder. Изменений схемы БД нет.

## 2026-12-22 — Консоль и экран

Миграция 039 разделяет уникальность открытых сессий на терминале по типу. Существующие записи и правила учёта времени сохраняются.

## Unreleased — terminal identity change and device events

### Added

- Additive036 operation history and deduplicated superuser device incidents.
- PIN-directed target DN/CSR validation, setup-time owner switch and durable
  same-CSR recovery; explicit IoT sync with administrator retry after failure.

### Fixed

- Previous-tenant certificates create actionable incidents in rejected auth;
  legacy CN fallback cannot bypass a numeric tenant mismatch. Successful auth
  has no additional identity-change query or fleet/device polling.


## Unreleased — demand-driven file manager

### Added

- Additive035 bounded per-terminal readiness probe, owner/view-bound single-use
  proof, strict current-certificate result registration and duplicate fencing.

### Changed

- New FM mode is checked only on explicit use. Active freshness advances on a
  validated start/renew ACK; passive reads/ticket fetches do not refresh it.
- Legacy hello remains compatible, but cannot downgrade an on-demand agent.
  Shared declarative package0.1.2; no payment/certificate issuance changes.

## 2026-11-12 — FM database isolation

### Changed

- FM agent/internal routes, including terminal authentication, use a separate
  bounded pool (default 2 connections per worker, no overflow). Payment pool
  settings are unchanged. FM acquisition/connect/command timeouts are 1/3/5 s;
  database failures return 503 with Retry-After, without automatic retries.
- Successful repeated FM hello certificate discovery is sampled every 300 s per
  identity/process; discovery counters count persisted observations, not every
  hello. Failed authentication is not sampled. Current SN/serial/activity checks,
  persisted agent heartbeat, generation fencing and 45 s readiness remain.
- FM database acquisition/total durations and failures are logged without
  request payloads or credentials. No schema changes or agent update required.

## Unreleased — payment parameter encoding

### Fixed

- Decode percent-encoded terminal payment fields as UTF-8 or Windows-1251 without
  replacing valid Cyrillic with replacement characters. Split form delimiters
  before decoding to preserve literal ampersands, equals and plus signs in values.
- Parameter values containing equals signs retain the first field separator.
- Previously persisted replacement characters require original source data for
  restoration; this change does not rewrite historical payments.

## Unreleased — FM v2 only

FM admission requires protocol v2 and MQTT navigation/user-write/drive capabilities; PB listing operations/results removed.

## 2026-10-11 — Terminal Issuing CA

Production выпущен из main `ba63536`; local signer и health проверены. Проверка обновления терминала773 и новых TLS/MQTT подключений остаётся за пилотом.

### Added

- Локальный Terminal Issuing CA signer с отдельным зашифрованным ключом, проверкой ключа/сертификата при запуске и явным выбором провайдера без автоматического fallback.

### Changed

- Терминальные сертификаты новой ветви сохраняют профиль действующего сертификата 773, включая serverAuth/clientAuth, SAN и notBefore на сутки раньше выдачи. PKCS#7/PFX содержат полную цепочку; аутентификация поддерживает прямую подпись прежним root и новую ветвь с прежней строгой привязкой SN/serial.

### Fixed

- `GET /api/ListMenuFile` принимает legacy-аутентификацию `Authorization: ClientCertificate <PEM|base64>` когда TLS client cert не предъявлен (клиенты `clsMenuCreator`). Fallback ограничен ListMenuFile; платёжные и прочие терминальные маршруты остаются строго mTLS.

## 2026-10-05 — File manager

FM agent mTLS metadata API, signed versioned S3 grants/checksum verification, additive migration032 and commit receipt reconciliation; file bodies never enter PB.

Значимые изменения терминального processing-контура. Журнал описывает текущее состояние продукта, а не последовательность промежуточных реализаций.

## Unreleased

### Added

- Policy v1 поддерживает опциональные env-настройки endpoint host/port, публичные IPv4 fallback и TTL кэша. Неверные routing-данные не меняют admission; без настроек сохраняется прежний JSON.

- Терминальный `GET /api/leo4proxy/policy` возвращает вычисляемое MQTT/RTP-разрешение по `Terminal.is_active`, факты запрета и независимый HTTPS-флаг, пока всегда `true`. Отключенные терминалы продолжают получать политику через mTLS; ответы не кешируются.
- Миграция 028 расширяет организацию настройками доступных версий сайта и видимости страниц лицензий; значения по умолчанию сохраняют существующую навигацию.

### Removed

- Alpha MCP-сервис вынесен в `MenuBuilder/l4mcp`; ProcessingBackend больше не содержит пользовательский MCP runtime.

### Fixed

- Публичный mTLS ingress не пропускает внутренний API выдачи PIN; терминальные XML-маршруты сертификатов сохранены.

## 2026-08-31

### Added

- Расчёт `GateGauge` работает через детерминированный движок слотов и битовых масок; одинаковый набор входных данных даёт воспроизводимый результат.
- События gauge-контура публикуются и принимаются через RabbitMQ/MQTT, а lifecycle приложения управляет подключением к шине.
- Alembic содержит миграции общей платформенной схемы для каталога услуг, версионирования меню и унифицированной модели активности терминала.

### Changed

- Активность терминала хранится в `terminals.is_active`, а лицензия отвечает за срок действия через `licenses.expires_at`; проверка terminal access использует эти независимые признаки.
- `ProcessingBackend` остаётся единственным владельцем цепочки Alembic для общей БД, которой пользуются processing-контур и MenuBuilder.
- Модели общей предметной области подключаются из пакета `etranprocessing_db`, без дублирования ORM-сущностей в backend.

### Removed

- Из лицензий удалены устаревшие поля `is_active`, `renewal_enabled` и `deactivation_requested_at`; состояние доступности больше не распределено между терминалом и лицензией.

### Fixed

- Истёкшие лицензии терминалов с отключённым продлением при миграции корректно переводятся в неактивное состояние до удаления прежних полей.
- Проверка сертификата и лицензии больше не зависит от удалённых признаков лицензии.

### Source window

- Проанализированы 7 последних коммитов общей истории: `94083c6`, `5a53bf6`, `8154d1d`, `d1a1412`, `84f233e`, `8ddf98b`, `d563c23`.
- В журнал включены только коммиты, затронувшие `ProcessingBackend` или принадлежащую ему цепочку миграций: `94083c6`, `5a53bf6`, `d1a1412`.
