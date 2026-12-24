# app1 / iot-rpc-rest-app: внешняя граница

## Управление экраном · 2026-12-22

IoT `ffbfe6f` выпущен для app1 и camera-runtime. На активном сокете экрана
все виды ввода проверяют привязку аренды и лимит в одной операции Redis.
Подтверждения адресуются в процессе владельца, проверка активной аренды
и пересылка ответа атомарны. Контракт установленных агентов и учёт времени
сохранены. [Замеры до и после выпуска, ограничения и тайм-аут открытия](../tasks/completed/2026-12-22-input-admission.md).

## Камеры и продление · 2026-12-21

IoT master `d1a6c3f` развёрнут для app1 и camera-runtime. Изменения допуска камер приходят из PostgreSQL через LISTEN, при потере подписки действует прямое чтение. О новых заданиях исполнитель узнаёт через Redis `app1.camera.jobs`, очередь `app1.internal.camera.wake` удалена. Задания сохраняются в PostgreSQL, команды устройствам доставляет RabbitMQ. [Проверки, ограничения и метрики](../tasks/completed/2026-12-21-camera-job-signals.md).

## Карточка камеры, консоль и HTTP-процессы · 2026-12-20

IoT master `f698d8e` выпущен для app1 и camera-runtime, MenuBuilder и signer работают на `8e6d9ab`. В `9a02b21` изменены только сценарий Tank и README. Фронтенд `a60b309` при опережении времени снимка до двух секунд ждёт и ещё раз проверяет его возраст. [Проверка и замеры](../tasks/completed/2026-12-20-app1-observation.md), [архитектура](https://github.com/OlegLebedevRU/iot-rpc-rest-app/blob/f698d8ee5726f188ddd03c97bbca51cc56d50733/docs/app1-worker-architecture.md), [предыдущая проверка](../tasks/completed/2026-12-20-app1-ctl.md).

Один координатор принимает все очереди устройств и очищает аренды. На production один HTTP-процесс. В Linux-тесте проверены один и два HTTP-процесса и замена PID без повторного bootstrap. Бюджет БД и ожиданий ACK делится. Владение WebSocket и лимиты ввода проверяются в Redis, вывод консоли доставляется конкретному соединению. Активная команда восстанавливается из журнала PostgreSQL. После аварийного обрыва без disconnect может потребоваться новая аренда. Карточка OpenIPC использует camera-observation. Проверки перед командами независимы. Не изменены учёт и контракты экранов. Для экрана v2 при продлении server_accepted не подтверждает terminal_healthy.

> 2026-11-16, source only: реализована смена идентичности Classic → Classic со стабильным SN, события SU и изоляция истории. Проверки и порядок выпуска: [handoff](../tasks/active/2026-11-16-identity-change.md). Production не проверен/не изменён.

## Camera4623 runtime recovery — deployed2026-11-10

IoT master179872f deployed to app1/camera-runtime: dedicated bounded DB pool,
driver deadlines, independent watchdog/backoff and pending same-boot hello
coalescing. Managed proxy rejects startup statement_timeout; final code omits
that parameter. Production samples showed queue0 and advancing owner/last_tick.
Local1215tests, builder1189tests and disposable-PG recovery passed. This does not
establish live playback: later RPC160 returned auth_failed; the user chose local
camera recovery, then confirmed the camera works. No new remote E2E was recorded.
Preserve physical binding/lease fences.
[Incident and release evidence](../tasks/active/2026-11-10-camera-4623-triage.md),
[logging rollout and authentication follow-up](../tasks/active/2026-11-10-docker-log-safety.md).

## Назначение
Оркестратор remote-input lease, MQTT/RPC и событий согласно локальной архитектуре.

## Границы ответственности
Server lease/owner/scope/TTL, ctl publisher, terminal event consumer, console RPC.
Исходники app1 вне текущего дерева: до реализации запросить разрешённый checkout и ревизию.
Владелец его БД/миграций должен быть подтверждён в том репозитории, не назначен по аналогии.

17E org allocation candidate (локальный код, 2026-09-27): внешний репозиторий
`iot-rpc-rest-app`, ветка `l4desk/fix-org-id-17e`, владеет `tb_orgs`, новой
`tb_org_reservations` и миграцией `0008_org_reservations`. Защищённый internal
API атомарно выделяет ID для MenuBuilder и повторяет ответ по `operation_id`.
Контракт описан в `docs/internal-api-contract-v1.md` внешнего репозитория.
IoT commit `60f7762` развёрнут на 87.242.100.34 2026-09-27:
`alembic current` = `0008_org_reservations`, app1 отвечает `/docs` 200.
Отрицательная межсервисная проверка из MenuBuilder для занятого ID 4
вернула `409 org_id_already_in_use`. Положительная регистрация `test05`
выделила `org_id=10000`: в IoT ровно одна организация и одна резервация
`l4desk-registration:4`.

## Внешние контракты
| Direction | Transport | Endpoint/topic | Main payload | Guarantees |
|---|---|---|---|---|
| BFF → app1 | REST/WS | /api/internal/v1/remote-input | lease, scope, input, trusted headers | внутренний API, owner/tenant checks требуются |
| app1 → l4desk → app1 | MQTT | srv/dev {SN}/ctl | ctl v1 / events | no retained actions, command_id/lease_id |
| app1 ↔ l4con | RPC/MQTT | tsk/rsp/cmt ↔ req/res/out | method/session/task | не заменять ctl-контрактом |

## Инварианты
Keepalive сервера должен обновлять локальную lease через terminal command.
Terminal event должен синхронизировать lease/UI; HTTP/PUBACK недостаточно.
Совместимость нельзя подтвердить только чтением BFF.

## State machine
Lease и stream state разделены; нормативная [lease lifecycle](../contracts/lease-lifecycle.md).
Локальные docs заявляют очистку server stream по stopped/failed; это не проверка runtime.

## Ключевые исходники
- [iot_client.py](../../MenuBuilder/backend/app/services/iot_client.py) — локальный consumer API app1.
- [video_control.py](../../MenuBuilder/backend/app/routers/video_control.py) — публичная BFF граница.
- Внешние DTO/publisher/consumer/tests — запросить у владельца app1 перед изменением.

## Проверка
Producer/consumer fixtures обеих ревизий, REST и WS keepalive → MQTT → ACK → local expiry;
тесты `test_step4_reproduce_and_contracts.py`, полный набор pytest (101 тест), ruff check/format.

## Актуальный статус реализации (Шаг 4)
- Поле `CtlLeaseRenew` сериализует каноническое wire-поле `command_id` UUID.
- Поддержаны семантика `renew_status` (`server_accepted`, `terminal_applied`, etc.) и `applied_deadline_ms`.
- Защищен режим камеры от сброса в desktop при re-acquire и scope upgrade.
- Безопасный идемпотентный release для владельца, изоляция эпох стримов.
- Сервис протестирован и задеплоен на хост 87.242.100.34 (200 OK на /docs).

## Источники и актуальность
- Authoritative docs: [E2E](../../docs/etran_arch-video-remote-desktop-e2e.md),
  [console](../../docs/ops_run-remote-console-diagnostics.md),
  [protocol specification](../../docs/ingress_iot/remote-input-protocol.md).
- Code references: BFF keepalive и schemas/service app1 актуализированы.
- Актуализировано: 2026-09-11, реализация Шага 4, деплой на 87.242.100.34.
- Обновить при: стендовой E2E-верификации и ревизии provisioning топиков.
