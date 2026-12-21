# l4media · L4RTP/1 и WebRTC

Negotiated siplite camera reader, configuration and verification:
[camera reader](../docs/etran_arch-siplite-camera-media-reader.md).

[Архитектура и порты](ARCHITECTURE.md) · [Сессии и транспорт](../docs/etran_arch-l4media-streaming-architecture.md) · [Ресурсы](../docs/etran_arch-l4media-resource-profiling-and-unit-budgets.md) · [Регламент выпуска](deploy/README.md)

## 1. Архитектура и сетевая схема

```text
Терминал (Windows, локальная машина):
  ffmpeg (desktop capture) ──► RTP UDP 127.0.0.1:5004 / RTCP UDP 127.0.0.1:5005
  └──► leo4proxy.exe --rtp-tunnel (mTLS SChannel, кадры L4RTP/1)
       └──► TCP 87.242.100.34:8443

Сервер 87.242.100.34 (Docker Compose проект `l4media`):
  ┌────────────────────────────────────────────────────────────────────────┐
  │ [l4media-nginx] (Порт :8443)                                           │
  │   - Терминация mTLS (проверка клиентского сертификата по CA)          │
  │   - TCP Stream Proxy Pass ──► ingress:9000                             │
  └───────────────────────────────────┬────────────────────────────────────┘
                                      │ TCP (L4RTP/1 stream)
                                      ▼
  ┌────────────────────────────────────────────────────────────────────────┐
  │ [l4media-ingress] (Python 3.14 и C11, POSIX epoll)            │
  │   - Разбор преамбулы: "L4RT" + v0x01 + SN                             │
  │   - Маршрутизация по SN (активная сессия и пара RTP/RTCP)    │
  │   - Кадр 0x01 → RTP на порт сессии Janus                              │
  │   - Кадр 0x02 → RTCP на порт сессии Janus                             │
  │                          type 0x03 (Keepalive)                         │
  │   - Внутренний Control & Stats HTTP API (:9100)                        │
  └─────────────────┬──────────────────────────────────┬───────────────────┘
                    │ RTP (UDP)                        │ RTCP (UDP)
                    ▼                                  ▼
  ┌────────────────────────────────────────────────────────────────────────┐
  │ [l4media-janus] (Janus WebRTC Gateway)                                 │
  │   - Streaming получает параметры точки от ingress                     │
  │   - WebRTC раздача (порты 20000-20100/udp для браузерных клиентов)     │
  │   - HTTP API (:8088), WebSocket (:8188), Admin API (:7088)             │
  └────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Спецификация сетевого протокола L4RTP/1

Протокол **L4RTP/1** разработан для надёжной инкапсуляции и передачи сырых UDP-дейтаграмм RTP и RTCP поверх одного шифрованного mTLS/TCP-соединения.

### 2.1. Преамбула соединения (Preamble)
Отправляется клиентом (`leo4proxy`) немедленно после установки TLS-соединения.

| Смещение | Размер | Поле | Значение / Описание |
|---|---|---|---|
| 0..3 | 4 байта | Magic | ASCII `"L4RT"` (`0x4C, 0x34, 0x52, 0x54`) |
| 4 | 1 байт | Version | `0x01` |
| 5 | 1 байт | Flags | `0x00` (зарезервировано) |
| 6..7 | 2 байта | SN Length | Длина серийного номера в байтах (Big-Endian, uint16) |
| 8..N | `sn_len` | Device SN | Идентификатор устройства / терминала (ASCII) |

Сервер валидирует Magic (`L4RT`) и версию (`0x01`), извлекает `SN` и ищет его в таблице маршрутизации. При невалидной преамбуле или неизвестном `SN` соединение разрывается.

### 2.2. Формат кадров (Frame Format)
После отправки преамбулы поток состоит из последовательности бинарных кадров:

| Смещение | Размер | Поле | Значение / Описание |
|---|---|---|---|
| 0 | 1 байт | Type | `0x01` = RTP<br>`0x02` = RTCP<br>`0x03` = KEEPALIVE |
| 1 | 1 байт | Flags | `0x00` |
| 2..3 | 2 байта | Length | Длина полезной нагрузки кадра (Big-Endian, uint16) |
| 4..N | `len` | Payload | Исходный RTP/RTCP пакет (от ffmpeg) |

- Кадры `0x01` отправляются на RTP-порт сессии.
- Кадры `0x02` отправляются на RTCP-порт сессии.
- Кадры `0x03` служат для поддержания активности соединения при паузах в видеопотоке.

---

## 3. Структура подпроекта

```text
l4media/
├── compose.yaml                 # Docker Compose стек l4media (nginx, ingress, janus)
├── pyproject.toml               # Конфигурация пакета l4media-archive, ruff, pyright, pytest
├── README.md                    # Руководство по запуску, деплою и тестированию
├── ARCHITECTURE.md              # Архитектура, порты, формат стрима, API и архивный контракт
├── .env.example                 # Шаблон переменных окружения
├── archive/                     # Модуль детерминированной архивации (L4D-15C-MEDIA)
│   ├── canonical.py             # RecordEnvelope, ArchiveManifest, валидация Draft 2020-12 схем
│   ├── guards.py                # Барьеры: RetentionGuard (>3 мес), PathSecurity, ActiveStreams, Verification
│   ├── store.py                 # Горячее хранилище телеметрии TelemetryStore (SQLite) и session summaries
│   ├── pipeline.py              # Жизненный цикл temp -> sha256 -> verify -> atomic rename -> purge
│   ├── restore.py               # Инструмент инспекции, восстановления и аудита трёхлетнего хранения
│   ├── worker.py                # Фоновый воркер архивации (по умолчанию отключен)
│   └── cli.py                   # Интерфейс CLI l4media-archive (status, archive, verify, restore, check-retention)
├── tests/                       # Набор тестов архивации (21/21 passed)
│   ├── test_archive_canonical.py
│   ├── test_archive_guards.py
│   ├── test_archive_pipeline.py
│   ├── test_archive_restore.py
│   └── test_archive_cli.py
├── nginx/
│   ├── Dockerfile               # Образ nginx:stable-alpine со stream mTLS модулем
│   ├── nginx.conf               # Корневой конфиг Nginx со stream {} блоком
│   └── stream.conf              # Профиль TLS 1.2 Schannel и proxy_pass ingress:9000
├── ingress/
│   ├── Dockerfile               # Образ Python с расширением CPython
│   ├── Makefile                 # Сборка расширения и проверки Linux
│   ├── app/                     # HTTP, аренда, Janus, Redis
│   ├── src/                     # engine.c и python_module.c
│   ├── spec/                    # Закреплённые версии контрактов
│   └── tests/                   # Тесты ядра, HTTP и совместимости
├── janus/
│   ├── janus.jcfg               # Конфигурация ядра Janus (nat_1_1, rtp_port_range)
│   ├── janus.plugin.streaming.jcfg # Настройки плагина Streaming
│   └── janus.transport.http.jcfg   # Настройка внутренних API 8088 и 7088
└── deploy/
    ├── deploy.sh                # Идемпотентный скрипт сборки и деплоя на сервер
    └── check.sh                 # Скрипт проверки статуса, логов, портов, mTLS и архиватора
```

---

## 4. Гибридный ingress

При создании точек Janus Streaming сессии и проверки кодеков используют один формат `media` с одной видеодорожкой. Пара RTP/RTCP, кодек, PT и fmtp сверяются с ответом `info` до выдачи маршрута и перед удалением. Параметры буфера ключевых кадров остаются на уровне точки камеры.

В контейнере работает один процесс Uvicorn с одним worker. [FastAPI](ingress/app/main.py) обслуживает HTTP, [координатор](ingress/app/service.py) резервирует порты и сериализует изменения сессии, адаптеры [Janus](ingress/app/janus.py) и [Redis](ingress/app/store.py) используют асинхронный ввод-вывод. [Модуль CPython](ingress/src/python_module.c) освобождает GIL на всё время работы [цикла epoll](ingress/src/engine.c). Только этот поток меняет таблицу пересылки. Увеличение числа worker в контейнере недопустимо.

Команды установки, продления, отзыва и чтения счётчиков идут по внутренней паре сокетов `SOCK_SEQPACKET`. Одновременно отправлена максимум одна команда. Кадры проходят от TCP до UDP и обратно в C. У каждого издателя свой RTCP-сокет, у нового подключения своя эпоха. Таймер по монотонным часам прекращает передачу независимо от доступности Python. Закрытие управляющего канала останавливает движок. При штатном завершении сервис отзывает маршруты и пытается завершить сессии. После аварии восстановление проверяет запись Redis, привязки устройства и точки, дедлайн и фактический формат Janus. Для v3 дополнительно сверяется идентификатор загрузки ядра.

`GET /health` показывает состояние процесса. `GET /ready` дополнительно учитывает последнюю проверку Janus, свободные пары портов и несохранённые переходы. Для диагностики одного источника служит `GET /stats/{sn}`. Поле `fresh_rtp` отражает успешную локальную отправку UDP. Декодирование проверяется у зрителя. В браузере замеры первого отображённого кадра доступны в Performance Timeline по именам `l4media.viewer.first-frame` и `l4media.publisher.first-frame`. Возраст кадра заполняется при наличии метки захвата.

### Сглаживание всплесков RTP

Когда большой кадр приходит по TCP одной пачкой, ingress может заполнить UDP-буфер Janus до того, как Janus прочитает пакеты. Для каждого соединения C-движок сразу отправляет до 40 датаграмм и до 48 КиБ полезных данных RTP за окно 1 мс. Первая датаграмма всегда передаётся целиком. Если следующий пакет превышает один из порогов, движок приостанавливает чтение этого соединения минимум на 1 мс. Остаток остаётся в штатном буфере разбора. Порядок TCP сохраняется. Обратная связь от Janus, другие источники и команды управления обслуживаются независимо. При смене маршрута остаток старых данных в буфере и сокете исключается из пересылки.

На обычном потоке пауз нет, пока не превышен порог. При длительном превышении задержка может накапливаться в TCP. Проверяйте свежесть изображения у зрителя. Для отключения задайте в окружении контейнера ingress `L4MEDIA_RTP_PACING=0` и пересоздайте только его. Изменять параметры Janus и агентов не требуется.

В `/stats/{sn}` за текущую эпоху соединения `rtp_pacing_waits` считает начатые паузы, `rtp_pacing_total_us` и `rtp_pacing_max_wait_us` показывают сумму и максимум завершённых пауз в микросекундах. Несколько пауз могут относиться к одному кадру. `rtp_pacing_pending_bytes` учитывает только отложенный хвост в буфере C, без очереди ядра. Для оценки результата сопоставляйте счётчики с потерями на UDP-сокетах Janus и статистикой WebRTC. Число пауз само по себе не доказывает улучшение.

### Диагностика одного соединения

В контейнере ingress возьмите `connection_epoch` активной трансляции из
`/stats/{sn}`. Для отдельного канала L4RT/2 используйте суффикс `:desktop`.
Укажите номер соединения в переменной EPOCH командной оболочки. Можно указать
несколько номеров через пробел. Доступ к управлению требует loopback и штатного
сервисного токена. CLI читает его в контейнере. Не передавайте токен в аргументах.

```bash
sudo docker exec l4media-ingress /app/.venv/bin/python -m app.debug start "$EPOCH" --seconds 120
sudo docker exec l4media-ingress /app/.venv/bin/python -m app.debug read "$EPOCH"
sudo docker exec l4media-ingress /app/.venv/bin/python -m app.debug read "$EPOCH" --detail
sudo docker exec l4media-ingress /app/.venv/bin/python -m app.debug stop "$EPOCH"
```

По умолчанию запись выключена. Срок 1–300 секунд, по умолчанию 60. Одновременно
до восьми подключений. Повторный start не сбрасывает выборку. Прочитайте отчёт
до истечения срока. При stop, отключении, смене маршрута или истечении времени
история удаляется. После перезапуска процесса заново определите номер соединения.
Видео и параметры доступа в журнал не записываются.

Счётчики TCP и обратного канала относятся ко всему интервалу. В `window` входят
последние 1024 RTP-маркера. Первая запись может содержать только часть кадра.
В `--detail` порядок полей задаёт строка columns. Время монотонное в микросекундах.

| Показатель | Как читать |
|---|---|
| read_gap_us / send_gap_us | Интервалы между чтениями последних частей кадров из TCP и завершениями отправки их маркеров в UDP. При 20 кадрах/с ожидается около 50 000 мкс, при 15 около 66 667 мкс. |
| read_to_send_us | Максимум от возврата чтения TCP до завершения sendto среди пакетов кадра, включая обработку соседних пакетов в том же чтении. |
| kernel_to_read_us | Оценка по последней временной метке ядра TCP для чтения. Возможна склейка сегментов, влияют коррекции системных часов. При отсутствии меток поле равно null. |
| frame_span_us / partial_reads | Разброс времени чтения пакетов одного кадра и число чтений с неполным блоком L4RTP. Фрагментация TCP допустима. |
| rtp_step / sequence_or_ssrc_changes | Шаг меток RTP и число разрывов последовательности или смен SSRC. Переход через ноль учитывается. |
| send_errors / feedback_dropped | Локальные ошибки отправки RTP в окне и отбрасывание обратной связи за интервал. Доставку и декодирование сверяйте отдельно на Janus и в браузере. |

### Проверки

Для Linux с GCC, make и uv выполнить в `ingress` команды `uv sync --frozen` и `uv run make test`. Для теста восстановления нужен локальный `redis-server`. Тесты запускают изолированное хранилище через Unix-сокет и имитируют ответы Janus. Проверка образов с реальным Streaming описана в [сценарии приёмки](ingress/tests/builder_smoke.py). Для неё требуются явные `L4MEDIA_JANUS_IMAGE` и `L4MEDIA_TEST_REDIS_IMAGE`. Запускать только в изолированной сети.

Для обычного запуска задать полный `repository@sha256:…` в каждой переменной `L4MEDIA_NGINX_IMAGE`, `L4MEDIA_INGRESS_IMAGE`, `L4MEDIA_JANUS_IMAGE` в приватном окружении стека. Сверить их с принятым релизом и эффективной моделью до пересоздания контейнеров через `sh deploy/verify-images.sh` из каталога стека. Согласовать значения с приватным override при каждой смене версии. Для архивного профиля подключить также `compose.archive.yaml` и задать `L4MEDIA_ARCHIVE_IMAGE`. Сборка и выпуск выполняются по [регламенту](../docs/ops_run-git-and-release-flow.md).

По умолчанию буфер ключевых кадров выключен. Для эксперимента на камерах одновременно задать `L4MEDIA_CAMERA_BUFFER_MS` и `L4MEDIA_CAMERA_BUFFER_BYTES` в пределах 1…2000 мс и 1…1048576 байт. Перед включением оценить память Janus для всего парка. Рабочий стол не использует этот буфер. Аренду выдаёт IoT. MenuBuilder проверяет доступ и вызывает только API сессий. Прямой записи в таблицу маршрутов нет.

### Штатный выпуск

По [регламенту](../docs/ops_run-beta-ci-cd.md) выпустить `l4media-ingress` с `--build-only`. На builder использовать Python 3.14 из окружения launcher с его `UV_PYTHON_INSTALL_DIR` и `UV_CACHE_DIR`. Для проверки кандидата задать `L4MEDIA_TEST_IMAGE`, `L4MEDIA_JANUS_IMAGE` и `L4MEDIA_TEST_REDIS_IMAGE` полными ссылками с digest и выполнить из корня checkout `uv run --no-project --python 3.14 python l4media/ingress/tests/builder_smoke.py`. Тест создаёт изолированную сеть и временные контейнеры. Затем запустить тот же компонент без `--build-only` на той же ревизии. Для изменений портала отдельно выпустить `menubuilder-backend` и `menubuilder-frontend`.

На production сверить итоговые образы, ID контейнеров соседних сервисов, ревизию, `/health`, `/ready` и согласованные возможности. Перенести принятые digest в конфигурацию постоянного запуска и повторить сверку без пересоздания стека. Во время перехода удалить прежнее монтирование статических маршрутов. Не запускать сборку на production. Для отката использовать предыдущий digest и совместимую конфигурацию.

### Проверка ICE при запуске видео

В Janus 1.4.7 используется полный ICE. В разделе `nat` файла `janus/janus.jcfg` задано `ignore_mdns = true`. Локальные имена браузера `*.local` недоступны шлюзу в сети сервера. Попытка разрешить их может задержать первый кадр. Параметр `ice_lite` управляет ролью ICE отдельно.

После изменения шаблона пересоздать только Janus на проверенном digest при отсутствии активных сессий. Сверить в ответе внутреннего `GET /janus/info` оба значения, `mdns-enabled = false` и `ice-lite = false`. Проверить первый кадр и продление аренды на камерах Tank и на тестовом экране без ввода. Проверить освобождение сессий и отсутствие новых ошибок разрешения mDNS в журнале.

## 5. Интеграция с MenuBuilder

См. [контракты и жизненный цикл](ARCHITECTURE.md). Перед запуском источника требуется активная авторизованная сессия.

## 6. Приёмочный сценарий (Локальное тестирование на терминале)

Для проверки сквозного видеопотока выполните следующие шаги на клиентской Windows-машине с установленным сертификатом терминала (`SN: a4b0000773c82116d210826`).

### Шаг 1: Запуск Leo4Proxy в режиме RTP-туннеля
`leo4proxy` проверяет сервер по CA `iot.leo4.ru` и логическому имени `dev.leo4.ru`, включая подключение к fallback IP. Сертификат с CN только IP или чужой CA проверку не проходит.

```cmd
leo4proxy.exe -f -v --rtp-tunnel --rtp-remote dev.leo4.ru:8443
```
*Примечание:* Туннель использует отложенное подключение (Lazy Connect) — исходящее mTLS соединение к серверу откроется автоматически при поступлении первого UDP-пакета от `ffmpeg`.

### Шаг 2: Запуск захвата рабочего стола через FFmpeg
Откройте второе окно командной строки и запустите захват экрана с кодированием в H.264:

```cmd
D:\ffmpeg\bin\ffmpeg.exe -hide_banner -f gdigrab -framerate 8 -i desktop -an ^
  -vf "scale=854:480:force_original_aspect_ratio=decrease,pad=854:480:(ow-iw)/2:(oh-ih)/2" ^
  -c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -pix_fmt yuv420p ^
  -g 16 -b:v 450k -maxrate 550k -bufsize 900k -payload_type 96 ^
  -f rtp "rtp://127.0.0.1:5004?rtcpport=5005&pkt_size=1200"
```

### Шаг 3: Мониторинг на стороне сервера
На сервере `87.242.100.34` отслеживайте логи:

```bash
# 1. Nginx mTLS лог: подтверждение подключения
sudo docker logs -f l4media-nginx

# 2. Ingress лог: преамбула SN и статистика пересылки кадров
sudo docker logs -f l4media-ingress

# 3. Janus принимает RTP для активной медиасессии
sudo docker logs -f l4media-janus

# 4. Просмотр счётчиков через Control API:
sudo docker exec l4media-ingress curl -s http://127.0.0.1:9100/stats
```

---

## 7. Архивация технических подробностей и управление хранением (L4D-15C-MEDIA)

Подсистема реализует требования шага **`L4D-15C-MEDIA`** и единого **Archive Manifest Contract v1** (`H-L4D-15A-DOCS-v1`).

### 7.1. Основные характеристики
* **Владелец архива (`owner_project`):** `l4media`.
* **Типы архивных записей (`record_types`):**
  * `media_stream_samples`: высокообъёмные периодические технические метрики потока (битрейт, fps, rtp/rtcp-пакеты, переданные байты, джиттер, rtt, потери, геометрия кадра).
  * `media_quality_events`: дискретные события деградации качества сессий (packet loss spike, freeze, keyframe request).
* **Горячие данные (STRICT HOT INVARIANT — никогда не удаляются):**
  * Таблицы маршрутизации Ingress (только активные маршруты).
  * Сводные строки и метаданные сессий (`tb_media_session_summaries`: длительность, итоговые счётчики пакетов/байт, причина завершения, тайминги).
  * Активные видеопотоки и данные, необходимые для активного обслуживания и реконсиляции.
* **Временной барьер (> 3 полных месяцев):**
  Архивируются и очищаются только данные закрытых месяцев старше 3 полных календарных месяцев. Попытка архивации более свежих месяцев отклоняется (`HOT_RETENTION_VIOLATION`).
* **Инвариант No-Purge-On-Mismatch:**
  Удаление горячих деталей допускается исключительно при 100% совпадении SHA-256, совпадении счётчиков строк, успешной выборочной декомпрессии и отсутствии активных потоков. При любом расхождении пакет помечается `failed`, а горячие данные не трогаются.

### 7.2. Команды CLI (`archive.cli`)
```bash
# Проверка конфигурации воркера и доступных закрытых месяцев:
python3 -m archive.cli status

# Выполнение пробной архивации без удаления (dry-run):
python3 -m archive.cli archive --month 2026-04 --dry-run

# Выполнение полной архивации с очисткой проверенных записей:
python3 -m archive.cli archive --month 2026-04

# Верификация контрольных сумм и структуры пакета на томе:
python3 -m archive.cli verify --batch-dir /mnt/l4desk-archive/2026/04/l4media/arch-media-2026-04-xxxx

# Восстановление записей из архива в SQLite или JSONL:
python3 -m archive.cli restore --batch-dir /mnt/l4desk-archive/2026/04/l4media/arch-media-2026-04-xxxx --output-jsonl /tmp/restored.jsonl

# Аудит 3-летнего хранения и видимости резервных копий (read-only):
python3 -m archive.cli check-retention --volume-root /mnt/l4desk-archive
```

### 7.3. Фоновый воркер и переменные окружения
Воркер запускается модулем `archive.worker`. По умолчанию он отключён для безопасности:
* `L4MEDIA_ARCHIVE_WORKER_ENABLED=false` (включение: `true`).
* `L4MEDIA_ARCHIVE_DRY_RUN=false` (режим симуляции без удаления).
* `L4MEDIA_ARCHIVE_VOLUME_ROOT=/mnt/l4desk-archive` (корень архивного тома).
* `L4MEDIA_HOT_TELEMETRY_DIR=/var/lib/l4media/telemetry` (каталог оперативной базы телеметрии).

---

## 8. Ограничения

Один контейнер обслуживает один набор маршрутов. При обновлении дождаться завершения сеансов. Пределы 128 клиентов и 96 стандартных пар портов требуют проверки под нагрузкой.

## Сертификат media: источник, обновление и защита от регрессии

Источник по умолчанию — серверные `iot-rpc-rest-app/crt/cert_0000.pem`,
`key_0000.pem` и `iot_leo4_ca.crt`. Compose монтирует их напрямую read-only:
отдельная устаревающая копия в `l4media/crt` больше не используется.
Пути задаются `MEDIA_SERVER_CERT_PATH`, `MEDIA_SERVER_KEY_PATH`, `CA_CERT_PATH`
в приватном `.env`. Ключи и сертификаты не включаются в image или Git.
Имя сервера фиксировано: `dev.leo4.ru`, независимо от IP подключения.

`nginx/verify-media-certificate.sh` проверяет serverAuth, цепочку только по
смонтированному CA, DNS-имя, сроки и совпадение публичных ключей сертификата
и закрытого ключа. Проверка выполняется до запуска nginx и в CI-deployer перед
заменой текущего контейнера. Ошибка останавливает выпуск без автоматической
выдачи или установки другого сертификата. Отзыв по CRL/OCSP этим gate не проверяется.

После обновления пары на сервере запускайте `sh deploy/reload-media.sh`.
Скрипт проверяет новые файлы в одноразовом контейнере, затем пересоздаёт только
media-nginx без зависимостей. Это нужно и после атомарной замены файлов:
существующий file bind mount может продолжать ссылаться на старый inode.
Изменение канонической пары затрагивает и её остальных потребителей; их
обновление выполняется отдельно по их регламентам.

2026-10-04 на production самоподписанная пара media заменена на существующую
CA-пару `dev.leo4.ru`; `openssl verify -purpose sslserver -verify_hostname`
и `nginx -t` прошли, выполнен reload только media-nginx. Это проверка TLS,
а не доказательство доставки/декодирования видео. Дальнейшее состояние выпуска
фиксируется в [handoff](../.agent-context/tasks/completed/2026-10-04-media-tls.md).

### RTCP feedback

Ingress sends each stream's upstream RTCP through its own connected UDP socket.
Janus learns this return endpoint from the first RTCP packet (normally an SR),
then sends PLI/other RTCP feedback to that socket. Ingress returns valid RTCP
as `type=0x02, flags=0x00, length=BE16, payload` frames over the same TCP
connection; there is no reverse preamble. Older send-only clients retain their
existing upstream behavior, but do not consume feedback. The terminal proxy
must read these frames and deliver them to the original local RTCP sender.

Feedback queues are bounded at 128 KiB per client; on saturation new packets
are dropped. Route changes and stop close the UDP socket and discard untouched
feedback frames. A TCP frame whose prefix was already sent is completed to
preserve framing. Disconnect discards all state; epoll epoch/generation tags
reject stale events after reconnect/rerouting. Feedback does not refresh RTP
freshness or transport activity. Run `make test` in `ingress` for socket-level
isolation, partial write, queue saturation, and lifecycle coverage.


## Независимый экран L4RT/2

Для согласованного CTL v2 и media v3 с типом desktop выделено пространство
источников `disp:l4rt2-*`. Издатель передаёт заголовок L4RT, версию 2, флаги 1,
двухбайтовую длину SN в сетевом порядке и исходный SN. Максимум 119 байт.
Дальше идёт обычное кадрирование RTP/RTCP. Внутренний ключ дисплея получает
суффикс `:desktop`. Такой суффикс запрещён во входном SN. Для подключения
нужен уже подготовленный маршрут. У камеры и старых клиентов остаётся L4RT/1.

При наличии `media_channels_v1` у агента портал может запросить отдельные
аренды stream по camera и desktop. app1 проверяет организацию, владельца и
сессию входа, запрещает повышение до input. Терминал сохраняет исходную
идентичность. БД 038 учитывает подтверждённое время каждого потока отдельно.
