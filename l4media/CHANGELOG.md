# Changelog — l4media

## Unreleased

### Changed

- Восстановление ingress начинается с общей проверки Janus. При сбое маршруты истекают локально, повторная проверка через 3 с. После успешного ответа точки сверяются группами по четыре.

- Переходы RTP доставляются из C в Python через отдельный локальный сокет. Полный опрос подключений каждые 0,5 с удалён. Истечение аренды и повтор неудачной записи теперь планируются отдельно от чтения статистики. Диагностика проверяет поколение маршрута и по запросу сверяет идентификатор потока.

- Python 3.14 управляет медиасессиями, Redis и Janus. Нативный модуль C11 обслуживает транспорт, обратный RTCP и прекращает пересылку по монотонному сроку аренды.
- Проверка возможностей Janus выполняется в фоне. Для каждого образа при запуске требуется проверенный digest.

### Fixed

- Остановленная сессия сохраняется до ожидания Janus. При ошибке удаления точки её порты зарезервированы до повторной сверки. Готовность сервиса проверяется через `/ready`.

### Removed

- Удалены прежний монолит ingress, прямое изменение маршрутов, статический маршрут и тестовая точка Janus `alpha-stream`.


### Added

- Negotiated `l4-media/3.0.0` accepts one immutable, versioned descriptor for desktop, USB and IP cameras, including native 3000x2000 HEVC. Existing management URLs select the exact shared schema via `X-L4-Media-Contract`; runtime Janus format probes, lifecycle identity and Redis restore retain the selected version. Frozen v2/camera schemas and RTP handling are unchanged.

- Janus RTCP feedback is returned to the originating L4RTP/1 client as type `0x02` frames over the existing TCP/mTLS connection. Per-stream connected UDP sockets isolate feedback; bounded nonblocking queues preserve partial TCP frames and discard unsent feedback on route changes/stop.

- Consolidated the accepted 18D source-build/registry scripts and historical
  handoff into main without replacing newer ingress lifecycle code or rolling
  back pinned image digests. Image references require explicit digests;
  Janus rebuild remains an explicitly requested operation.

- Перенесены в репозиторий уже работавшие на сервере Redis-сохранение медиасессий и маршрутов, а также проверка существующего Janus mountpoint перед повторным использованием.
- Авторизованный сервисный `POST /api/v1/media/sessions/renew` продлевает TTL единственной активной медиасессии по SN после подтверждения lease keepalive.
- Авторизованный сервисный `POST /api/v1/media/sessions/stop` штатно удаляет активную медиасессию по SN после остановки потока.

### Fixed

- Watchdog отсчитывает TTL от последнего успешного продления; Redis-запись получает тот же срок и восстанавливает его после рестарта ingress. При прекращении keepalive маршрут и mountpoint удаляются автоматически.
- `/health.active_media_sessions` считает только ACTIVE/STARTING, как защищённый `/api/v1/media/metrics`; завершённые записи больше не выглядят активными.
- Ingress требует `L4MEDIA_SERVICE_TOKEN` и `JANUS_ADMIN_SECRET` из окружения и не запускается с резервными значениями из исходников.
