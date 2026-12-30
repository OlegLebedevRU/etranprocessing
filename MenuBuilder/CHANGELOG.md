# Changelog — MenuBuilder

## Unreleased — пилот L4Desk, видеостена и файлы

### AI Assistant

- Новый диалог начинается с диагностики Windows и сертификата. В Classic через «Расширения» или `@PlaterraTerminal` можно подключить отчёты, лицензию, меню и просмотр custom. Отключение архивирует ветку и отменяет ожидающие подтверждения.
- Простые запросы отчётов за сегодня, вчера, прошлую неделю и последние семь дней обрабатывает портал без обращения к модели. Для продолжения разговора передаются параметры отчёта без текста с готовыми суммами.
- В Classic конфигурацию Platerra и Postomat можно открыть из каталога custom на дисках C и D.

- Добавлены раздел с персональными диалогами по устройствам, переход из списка L4Desk и интеграция с Yandex AI Studio. Суперпользователь видит статистику фактического расхода токенов выбранной организации.
- В L4Desk доступны диагностика дисков и памяти Windows и срок сертификата. В Classic дополнительно доступны сводные отчёты, срок лицензии, создание копии меню после подтверждения и просмотр небольших конфигураций в браузере. История разделена по профилям.
- Для включения облачного чата нужны миграция 040 и [настройки пилота](../.agent-context/tasks/active/2026-12-28-ai-assistant.md). Генерация по умолчанию выключена.

### Fixed

- По результатам установки на чистой Windows 11 в письмо и справку добавлены предупреждение Edge о редкой загрузке и шаги первой активации в l4pin, включая диалог замены сертификата.

- После первого подтверждения email владелец получает инструкцию по подключению ПК. В мастере и при повторной выдаче PIN доступны проверка подписи, ссылка на публичный корневой сертификат и помощь при блокировке антивирусом. Мастер отдельно показывает выдачу PIN и выпуск сертификата сервером.

- Письма регистрации и подтверждения почты учитывают HTTPS-порт портала. При отсутствии `FRONTEND_BASE_URL` используется единственный HTTPS-адрес на порту 3000 из `CORS_ORIGINS`. При неоднозначности нужно явно задать `FRONTEND_BASE_URL`. Результат отправки регистрации сохраняется в `email_logs` без текста письма. В аудите различаются ожидание, истечение ссылки и подтверждение.
- Открытия страницы регистрации можно считать по отдельному запросу браузера в журнале Nginx.

- При сбое хранилища пользователей и сессий вход и обновление сессии возвращают 503. Портал позволяет повторить проверку и не завершает работу других вкладок из-за временной недоступности сервера.

- Суммы и итоги в чате теперь форматирует MenuBuilder. Платежи и баланс приходят в копейках, инкассации в рублях. Ассистент показывает данные отчёта без повторного пересчёта моделью.

- Ассистент сверяет запрос отчёта с вызовами функций. Если модель пропустила отчёт, для явно заданного диапазона дат портал запрашивает данные сам. При неоднозначном периоде просит уточнение.

- При сбое ICE видеостена пробует восстановить приём через действующую сессию Janus без повторного запуска источника. Закрытая плитка не начинает восстановление.

### Added

- При передаче файла видны четыре этапа, прошедшее время и объём. Браузер показывает процент для измеряемых этапов и ожидание подтверждения там, где число переданных байтов неизвестно.

### Changed

- Суперпользователь может вручную указать любой свободный номер терминала от 1 до 9 999 999. Автоподбор по-прежнему использует диапазон 1 000 001–1 999 999.
- Для аккаунтов L4Desk подключение доступно без покупки подписки. В списке может быть до 10 ПК, включая отключённые и ожидающие активации. Удаление освобождает место. Существующие ПК сохраняются.
- На экраны ПК, консоль и файловый менеджер выделено 30 минут в сутки на пользователя. Параллельные сеансы расходуют время отдельно. Управление экраном входит в его сеанс. В полночь по Москве время обновляется.
- По исчерпании времени «Продлить» бесплатно возвращает 30 минут. Портал даёт две минуты для продления и позволяет закончить начатую передачу файлов. Платёжная история и сроки не меняются.
- L4Classic, камеры и журнал ESP32 в пилотный учёт не входят. Для включения или отключения пилота задайте одинаковый `L4DESK_PILOT_ENABLED` в обоих backend. По умолчанию пилот включён.

## Unreleased — камеры и файлы

### Added

- Видеостена до четырёх IP-камер с единым списком, фокусом, перестановкой и независимой остановкой. Каждая трансляция учитывается отдельно.

### Changed

- Камеры и экраны используют общий компонент видеостены. Одиночный просмотр камеры и стена выполняют одинаковую проверку устройства перед стартом.
- Каталог камер поддерживает поиск по Ctrl+K, фильтры связи, сетку и компактный список.
- Файловый менеджер объединяет ранние уведомления о создании сеанса и выдаче билета перед чтением подтверждения. Сохраняются ограниченное ожидание и проверка срока, применённого агентом.

## 2026-12-22 — Консоль и экран

Единый жизненный цикл консоли и видео, отдельный учёт и доступ роли 3 в своей организации. Поиск по терминалам, вывод по фрагментам, профиль команды. Требуется схема 039 и app1 с отдельным слотом консоли.

## Unreleased — управление рабочим столом

- Включение и отключение ввода привязано к аренде и экземпляру текущего экрана. Общий координатор продлевает просмотр, а сигнал присутствия оператора обрабатывается в портале.
- Убраны повторная аренда при включении управления, отдельный таймер продления и накопление всех результатов кликов в памяти. Исправлена обработка статуса агента, подтверждений горячих клавиш и выхода со страницы.

## 2026-12-21

- В диагностике видео свежесть RTP определяет ingress по монотонному времени. Служебные пакеты и расхождение часов больше не делают остановившийся поток живым. Для сессий с дескриптором проверяется ожидаемый экземпляр потока. Запросы используют общий пул HTTP-соединений.

- При просмотре камеры с арендой 60 с и рекомендацией сервера от 15 с браузер распределяет первые продления по пяти временным интервалам в зависимости от номера устройства. Первое продление через 4–14 с, следующие раз в 10 с. У экранов прежний интервал. После временного сбоя плеер возвращается с двухсекундного повтора к обычному расписанию.
- При поступлении кадров с закрытыми настройками и без активных команд состояние камеры обновляется раз в 30 с, при изменении присутствия и восстановлении связи. Открытие настроек и потеря свежих кадров сразу возвращают чтение по событиям.

## 2026-12-20

- При зависании открытия WebSocket Janus плеер повторяет попытку через 1,5 с. Вторая попытка допускает ожидание до 6 с. После создания сессии подключение автоматически не дублируется.
- При закрытии потока плеер освобождает соединение Janus без повторных команд к уже удалённой точке. Разрыв связи отменяет ожидания и таймеры плеера.

- При подготовке камер состояние регистрации и возможности читаются вместе. Проверка предыдущего запуска приходит с арендой после точной проверки владельца. Сначала требуется обновить app1. Неопределённый ответ блокирует запуск до создания медиамаршрута.
- При отсутствии отчётов о качестве повторные запросы выполняются через 15, 30 и затем 60 секунд. События и подтверждения команд обрабатываются с прежним приоритетом.

- Статус устройства и состояние видеопотока приходят за один запрос к app1. Отсутствие записи до START больше не требует отдельного запроса. Для экранов и камер ручная остановка проходит один раз через координатор сессии.

- Продление аренды камеры получает медиасрок вместе с состоянием от app1. Проверяются владелец, идентификатор часов и весь путь запроса. Для предыдущей версии app1 сохранено отдельное чтение. Внутренние запросы к IoT и медиасервису используют пул соединений с отдельными заголовками и cookies для каждого вызова.

- При старте просмотра браузер дожидается времени получения телеметрии, если его часы отстают не более чем на две секунды. После ожидания заново проверяется свежесть снимка. Отмена запуска прерывает ожидание.
- Карточка OpenIPC получает состояние подключения, аренду и последнюю телеметрию одним запросом к app1. Неизвестный статус аренды остаётся неизвестным. Проверки перед командами выполняются отдельно. Сначала требуется выпуск app1 с GET devices/{device_id}/camera-observation.


## Unreleased — видеонаблюдение

### Changed

- Просмотр использует API сессий ingress. Портал запрашивает статистику конкретного устройства и объединяет одновременные запросы WebRTC.
- Добавлены измерения первого отображённого кадра, замираний и обратной связи RTCP.

### Removed

- Убраны прямое создание и удаление точек Janus, обход управления сессиями и неиспользуемый параметр `L4MEDIA_JANUS_URL`.

## 2026-12-20 — Обновление окружения

- Backend и l4mcp перешли на Python 3.14.11 и обновлённые зависимости.
- Обновлены React, Ant Design, TypeScript, Vite, Vitest и Playwright.
- Браузерные проверки учитывают уведомления WebSocket, выбор устройства в дереве и повторную выдачу PIN.

## Unreleased — terminal identity change and device events

### Added

- Superuser-only stable-SN Classic → Classic identity-change action with pending
  cancellation, PIN issuance and exact-operation IoT sync retry.
- Device incident inbox with explicit status/comment handling and new-event
  badges in Administration and Device Events; shared browser-only count polling.

### Changed

- Video and console navigation reuse the current organization's device list.
  Video, cameras, console and file manager request terminal settings only for
  matching device IDs. File manager groups presence updates and only updates
  its countdown while a session is draining.

- Generic terminal editing no longer changes tenant directly. Schema gate accepts
  additive036; source payment history stays with the original tenant.


## Unreleased — demand-driven file manager

### Changed

- Fleet listing no longer polls file-manager readiness across the park. Explicit
  terminal selection requests a bounded probe and binds its proof to session
  start. Closing/switching cancels stale selection results; no automatic acquire.
- Existing live legacy agents retain selected-terminal compatibility. Schema
  gate accepts034 and additive035 for the ordered PB migration rollout.

## Unreleased — payment reports

### Added

- Payment type filter: all by default, card, or cash (including legacy type0).
- CSV exports include every parameter from the displayed payment rows in distinct
  columns by code and description, preserving empty and repeated values.

## Unreleased — camera admission errors

### Fixed

- Camera queue saturation and stale telemetry no longer appear as another
  operator's active session. Actual stream/lease conflicts retain their warning.

## Unreleased — desktop streaming compatibility

### Fixed

- Keep pre-HEVC agents on the authorized CTL-v1 H.264 path for Auto/H.264;
  native H.264 descriptors retain their existing path. Unknown browser codec
  APIs do not block legacy SDP negotiation, and a cold probe cannot expire the
  browser report during the same START request.
- Separate codec availability from native transport configuration, explain
  server negotiation/configuration refusals, and clean up a prepared legacy
  media route when START is refused or times out.

### Added

- Explicit desktop-only Compose overlay for proxy delivery ports and IoT HEVC
  chain flags; applying it remains a separate deployment step.

## Unreleased — native nominal camera cohort1.4

- Prepare the exact camera1.4/cadence0.3/enrollment0.5 cohort without achieved-FPS
  validation in BFF. Native Auto and the common media3 track remain unchanged.
- Retain explicit stored camera13 lifecycle selection; new validated START uses
  camera14 marker. Mixed state revisions and old admission tickets fail closed.
- Native START waits for current-device inventory and the selected native source;
  pending refresh cannot start an attempt or use an empty legacy source fallback.

## Unreleased — camera lifecycle revision forwarding

- Persist camera13 context in the existing server-owned video session marker
  only after validated native START. Generic state, mountpoint, STOP and
  keepalive readers retain the exact five-header bundle despite the producer's
  historical usb-camera presence token.
- Fence returned stream identity against the captured provider epoch; retain
  trusted native context for compensation before the local commit succeeds.
  Desktop/USB negotiation, frozen schemas and frontend remain unchanged.

## Unreleased — camera CTLv1 attempt identifiers

- Allocate random UUID4 operation and stream IDs once in the encrypted camera
  preparation ticket, preserving them through readiness and duplicate START.
  Camera CTLv1 rejects the previous UUID5 values copied from common media START.
- Reject old/malformed tickets and conflicting running-attempt identities before
  creating another route. Common MEDIA session UUID5 and desktop IDs are unchanged.

## Unreleased — camera measured nominal cadence adapter

- Add exact observation1.3/cadence0.2/enrollment0.4 selection with the same common
  media3 track and unchanged admission0.2. Historical packets remain immutable.
- Bind encrypted preparation/readiness tickets to the full revision selection;
  old or mixed tickets cannot acquire the new cadence interpretation.
- Keep nominal FPS under common parsing bounds while leaving full stream proof
  to the explicit producer policy; remove the old camera20/30 geometry budget.
- This candidate does not deploy, activate, rewrite camera Auto/RTP or change
  desktop request budgets, clock semantics or configuration writers.

## Unreleased — camera media-v3 adapter

### Added
- Camera1.2 observation and enrollment0.3 selection for the shared media-v3
  descriptor/track, with separate port2/boot/issuer readiness and admission.
- Pre-lease camera preparation with one original30s wait, strict5s readiness,
  cancellable UI and correlation-safe compensation of an ambiguous START.

### Changed
- Desktop startup keeps its full HTTP START budget after lease acquisition;
  the camera30s deadline no longer cancels valid desktop starts. Cancellation
  and stale-response cleanup remain active for both paths.
- Camera Medium/HD now select low/default media policies without fixed-size
  presets or camera configuration writes. Native Auto remains unchanged.
- Media HTTP always selects the common v3 header; camera authority headers
  remain on IoT requests. Legacy camera-media v2 is rejected on the v3 flow.

## Unreleased — FM v2 only

FM uses MQTT navigation and mandatory confirmed close only; legacy PB listing and optional unconfirmed close removed.

### Added

- Separately gated Native Auto camera1.1 negotiation with typed device observation,
  exact geometry, cadence-bound descriptors and four revision headers. All three
  peers must explicitly support the bundle; frozen1.0 remains unchanged.

- Gated camera admission through prepare, enrollment and fresh readiness before
  lease/media/START, with opaque owner-bound BFF tickets and explicit IoT141
  revision headers. The gate defaults off; Native Auto cadence remains blocked
  pending cross-owner negotiation.

- CAPTCHA providers `smartcaptcha/native/off`: подписанный native challenge для login/register/resend, UI без Yandex в native-режиме; прежние настройки сохранены для отката.

- Внутренний RS256 JWT issuer-signer с совместимым HMAC-контрактом MenuBuilder, отдельной приватной сетью, non-root процессом и read-only подключением закрытого ключа. Повторы запросов идемпотентны; timestamp, nonce, issuer context и TTL проверяются.

### Changed

- Desktop video selects the shared media 3.0.0 contract. Medium/HD (`low/default`)
  request quality policies while the source supplies concrete native geometry,
  cadence and codec facts. Mixed versions and unsupported formats fail explicitly;
  existing camera admission and playback remain unchanged.
- Desktop v3 START allows up to 35 seconds before and after media preparation,
  bounded by the existing lease deadline. Capability/READY HTTP and UI waits
  accommodate cold native activation without retrying START or extending leases.

- Bound video keepalive including authentication wait, cancel obsolete renewals,
  preserve generation isolation, and distinguish server STOP from producer exit.
- Prepare producer START timing after media allocation. Add a review-only native
  Auto FPS cadence definition and parser conformance examples.

- HEVC desktop admission uses issuer-relative durations and a local monotonic
  anchor instead of device UTC. Explicit admission_clock capability gates
  a fresh cheap START confirmation; camera CTLv1 remains unchanged.

- Desktop HEVC capability accepts retained measurements with a fresh applicability
  check and forwards the selected profile. Inventory refresh reloads codec state;
  unknown encoder_busy is displayed as a deferred check instead of absent H.265.

- Публичный ключ JWT в MenuBuilder и nginx заменён на `lk-key-000003_public.pem`. Внутренний URL имеет приоритет; serverless-путь сохранён как выключенный резерв до проверки нового ключа. Ответы внутреннего issuer/резерва проверяются по RS256 и контексту пользователя/сессии.

### Fixed

- Restore desktop H.264 and Auto without HEVC through the existing H.264
  route-before-START adapter. HEVC-only native v3 capabilities no longer reject
  this path; modern viewers can attach to its existing authorized media route.
- Cancel pending video starts on STOP/selection changes, ignore late responses,
  and disable automatic auth replay of START/lease mutations. Camera preparation
  shows its current stage and remains cancellable before a lease exists.

- Отсутствие service secret в production возвращает ошибку конфигурации вместо выдачи mock JWT; параллельные запросы разных сессий и ролей больше не объединяются в одну выдачу.

- Вызов внешнего JWT issuer больше не обрывается на стороне serverless (HTTP 499) при медленном cold start или отмене login/refresh: read timeout 32 с (выше лимита Yandex 30 с), connect отдельно 3 с, общий бюджет 50 с; producer single-flight защищён от cancel вызывающего; HTTP 499/408/429 и таймауты httpx ретраятся.

## 2026-10-05 — File manager

Standalone Files in Classic/L4Desk, agent/MQTT preflight, common files lease, metadata BFF and direct S3 transfers up to64MiB with fail-fast cancellation.

Значимые изменения административного backend и пользовательского web-интерфейса. Журнал фиксирует доступные возможности в их итоговом виде.

## Unreleased

### Changed (2026-10-03)

- L4Desk переходит на подписку конкретного терминала: первый неудалённый бесплатен, дополнительные оплачиваются на 1/3/6/12 месяцев с тремя днями grace после оплаченного срока. При выключенной ЮKassa покупки и платные возможности закрыты; один коммерческий флаг открывает их в обоих backend.
- Страница «Подписки» объясняет статусы и действия, показывает корзину и историю платежей. Статистика времени console/video отделена от денег; старые начисления и их mutation API заморожены. Администратор корректирует срок с причиной и аудитом.
- Выпуск 8bb0359 доставлен в production через builder/registry/pull; применена аддитивная миграция 029 (`paid_until`), без новых таблиц и переноса старых балансов. ЮKassa остаётся выключенной.

### Added (2026-09-29)

- В области удалённого управления F8 и кнопка «Удержать курсор» приостанавливают локальную передачу перемещения, кликов и клавиш; повторное нажатие возобновляет ввод. При выходе из управления пауза сбрасывается.

### Added

- Суперпользователь задаёт для организации доступ к Classic, L4Desk или обеим версиям, версию по умолчанию и видимость страницы лицензий отдельно в каждой версии. Прежнее поведение сохранено для организаций без явного выбора.
- Редактирование адреса, примечания и часового пояса терминала доступно из списка L4Desk через ту же форму и API, что в Classic.
- Список терминалов L4Desk получил поиск по SN/адресу/названию, фильтр по номерам и диапазонам, сортировку по последнему выданному PIN и другим полям, а также пагинацию над таблицей; терминалы после первой сотни теперь доступны.
- L4mcp v1 выдаёт ролям 1, 3 и 5 собственные API-токены на странице MCP, проверяет выбранный терминал и `svc_online` перед короткой консольной командой и использует штатный учёт console-сессии.
- MCP-инструменты показывают состояния сертификатов и PIN по точным номерам или ограниченному диапазону, выдают не более пяти PIN за вызов через действующую политику биллинга.
- В онбординге выбирается платформа Windows, Linux или ESP32; тег `sys` сохраняется при повторной попытке подключения.
- Владелец L4Desk может получить новый PIN для своего терминала и скопировать ещё не активированный код прямо из списка. Повтор после сетевой ошибки и перезагрузки страницы использует ту же операцию.

- Изолированный E2E-контур может проверить отказ после адресного лимита бесплатных минут без платежа; для остальных tenant штатный лимит 120 минут не меняется.
- Видеовкладка получает сигналы изменения presence и stream через защищённый BFF WebSocket; после сигнала перечитывает актуальный REST status и восстанавливается после разрыва соединения.
- Суточный usage может проводиться после локальной полуночи отдельным фоновым worker; он выключен по умолчанию и требует явного списка tenant.

### Changed

- Список L4Desk-терминалов использует всю доступную ширину окна; столбцы и действия стали компактнее, поэтому на обычном десктопе горизонтальная прокрутка не нужна.
- Страница видеонаблюдения при открытии сворачивает боковую навигацию, отдаёт больше места кадру и размещает действия трансляции и управления рядом с ним. Режимы в интерфейсе называются Medium и HD; браузер позволяет выбрать подгонку кадра или просмотр в исходном размере.
- Периодический опрос состояния app1 заменён watch-сигналами; счётчик кадров берётся из локальной статистики WebRTC без HTTP-опроса. Продление аренды сохранено.
- Владелец L4Desk может получить аренду video/input/console только для устройства своего tenant; console WebSocket требует явную аренду.

### Fixed

- Первое включение управления после запуска видео больше не зависает при отказе аренды: интерфейс показывает причину и позволяет повторить попытку. Управление рабочим столом доступно при профилях Medium и HD; отключение управления само по себе не освобождает аренду потока. Запрет для камеры и проверки аренды сохранены.
- Читающие инструменты L4mcp объявлены безопасными для просмотра; инструкция Codex устанавливает режим `writes`, чтобы список и состояние терминалов, проверка консоли и отчёты не требовали подтверждения. Выдача и отзыв PIN, а также выполнение команды сохраняют отдельный контроль.
- Страница MCP снова показывает карточки будущих сценариев и принимает пожелания через существующую форму обратной связи рядом с рабочими настройками подключения.
- Публичный маршрут L4mcp пропускает клиентов без браузерной cookie к проверке API-токена в MenuBuilder; страница подключения поясняет назначение `bearer_token_env_var`.

- Клавиша удалённого управления передаёт печатный символ только при нажатии; событие отпускания освобождает VK без повторной вставки символа.

- Владелец L4Desk с ролью 5 может открыть профиль в настройках; ограничение доступа наблюдателя сохранено.

- При открытии видео по номеру терминала источники загружаются автоматически; запоздалый inventory предыдущего устройства не заменяет текущий.

- Мягко удалённые L4Desk-терминалы исключаются из списка и счётчика страниц; обычные терминалы без L4Desk-записи остаются видимыми.

- Статус L4Desk-терминалов обновляется по тому же источнику IoT, что управление устройствами. Недоступный статус отображается как неизвестный; PIN и устаревшие ответы не переносятся между tenant.
- Мастер больше не предлагает устаревший агент 1.7.7. Принята версия 1.8.2-beta-1; до публикации подтверждённой ссылки загрузка не предлагается.

- В узком окне таблицы терминалов и лицензий сохраняют читаемую ширину и прокручиваются горизонтально. Основной идентификатор — номер терминала; SN сокращается в одну строку с просмотром и копированием полного значения.

- Успешный платёж и повторный poll обновляют сохранённое коммерческое состояние tenant в той же транзакции; после погашения долга Hub показывает восстановленный доступ без ожидания фонового worker. Частичная оплата не снимает блокировку при оставшемся долге после grace.
- Административный Hub на основном сайте направляется в MenuBuilder с проверенным JWT; финансовый обзор корректно показывает баланс, когда PostgreSQL возвращает сумму в типе Decimal.
- WebSocket просмотра видео допускает владельца L4Desk с ролью 5 без отдельного `video:view` в JWT, сохраняя проверку прав viewer и принадлежности устройства tenant.
- Владелец L4Desk с ролью 5 получает во фронтенде то же право просмотра видео, что и в backend; состояние `control/status` и обновления видеовкладки загружаются при выборе терминала.
- Compose передаёт значение `AUTH_USERS` из приватного env-файла буквально: символы `$` в хеше больше не воспринимаются как переменные окружения и не повреждают резервную авторизацию.
- Регистрация и создание организации администратором резервируют `org_id` в IoT перед записью tenant; занятый ID больше не назначается другой организации. Повтор подтверждения регистрации использует прежнюю резервацию, а недоступный IoT останавливает создание tenant.
- Video/console usage фиксируется подтверждёнными порциями примерно раз в минуту и остатком при штатной остановке. Курсор и суточный счётчик обновляются одной транзакцией; недоказанный хвост после потери provider epoch не начисляется. Длинная сессия больше не объединяет раздельные запуски после сбоя.
- Поздние порции после проведения суток накапливаются в audit, включая порции без денежного изменения; следующая финансовая корректировка рассчитывается от накопленного итога, сохраняя исходную проведённую строку.
- Кратковременный сброс нового соединения PostgreSQL повторяется до пяти раз с паузой; соединение внутри начатой транзакции не переподключается автоматически.
- Проверка бесплатного суточного лимита использует локальную дату tenant, совпадающую с учётом минут, в том числе до первого платежа.
- Продление video lease теперь продлевает watchdog соответствующей медиасессии ingress; активная трансляция не теряет RTP-маршрут после 600 секунд.
- Штатная остановка трансляции удаляет активную медиасессию ingress по SN, даже если ID потока отличается от ID медиасессии.
- Onboarding передаёт платформе уже выданный `device_id` и подтверждает совпадение tenant, terminal, SN и ID перед статусом ready. Успешный provisioning отражается в runtime-записи терминала.
- Локальные video/console сессии сохраняются и закрываются по внутреннему ID терминала; закрытый интервал единожды попадает в суточный usage. Месячное начисление обрабатывает только подтверждённый IoT `device_online` для явно включённых tenant.
- Аренда браузера использует session ID из JWT: несовпадающий `session_id` в acquire отклоняется, а ошибка транспорта при release больше не выдаётся за успешное освобождение.
- Редактирование тестового владельца L4Desk в админке сохраняет `role_id=5`; backend отклоняет несовпадение текстовой роли и её ID, чтобы смена пароля не лишала пользователя доступа к консоли.
- Повторное подключение консоли создаёт локальную сессию с уникальным ID аренды; прежнее повторное использование browser session ID приводило к конфликту уникальности и HTTP 500.

## 2026-09-22

### Added

- Корневой раздел L4Desk «Терминалы» (`/terminals`): список, readiness, read-only SN/`device_id`, «Подключить терминал», повтор provisioning, переходы в консоль и видеонаблюдение.
- Единый server-side use case создания terminal business record (`terminal_creation_service`) с канонической формулой SN `a4b<device_id>c<random>d<DDMMYY>`.

### Changed

- Порядок корневых разделов L4Desk: Терминалы → Видеонаблюдение → Консоль → Настройки → MCP → Лицензии. Classic profile не изменён.
- Мастер подключения перенесён из «Консоли» в «Терминалы»; консоль без терминалов направляет в «Терминалы».
- Новые `device_id` выдаются только в диапазоне `1000001…1999999` (admin и L4Desk).
- Форма создания терминала больше не принимает SN и `device_id` от пользователя.

### Removed

- Отдельная формула SN `SN-L4D-…` и allocator `max(device_id)+1` в L4Desk onboarding.
- Вложенный раздел «Терминалы» в L4Desk-настройках (URL `/settings/terminals` в L4Desk redirect на `/terminals`).
- Действие создания терминала из «Консоли».

### Fixed

- Provisioning больше не переписывает уже выданные SN и `device_id`.
- Повтор идемпотентной L4Desk-операции не создаёт второй terminal business record.

## 2026-08-31

### Added

- Появился tenant-aware каталог категорий и услуг с отдельным API и экраном управления; сервисы меню связываются с элементами каталога.
- Версии меню и их снимки распространяются до терминальных привязок, поэтому опубликованное состояние можно однозначно сопоставить с терминалом.
- Мониторинг использует детерминированный gauge-движок и RabbitMQ/MQTT-шину; отображаются согласованные агрегаты и статусы.
- Раздел интеграций стал полноценным каталогом доступных подключений, а отчёты получили явные фильтры периода.
- В карточке устройства доступны обнаружение коллизий идентификаторов и операции управления клонами.

### Changed

- Интеграция с Leo4 IoT использует `internal API v1`; nginx передаёт нормализованный tenant/user context и внутренний service key вместо пользовательского JWT.
- Переключение tenant-контекста обновляет пользовательскую сессию и связанные кэши интерфейса, поэтому данные экранов соответствуют выбранной организации.
- Биллинг рассчитывает статус по активности терминала и сроку лицензии; продление и восстановление доступа представлены как разные режимы оплаты.
- Административный список терминалов показывает актуальный IoT-статус и использует унифицированную модель активности.
- Фильтрация привязок меню ограничена выбранным tenant-контекстом и не смешивает терминалы организаций.

### Removed

- UI и billing API больше не зависят от `licenses.is_active`, `licenses.renewal_enabled` и `licenses.deactivation_requested_at`.
- Интеграция с IoT-платформой больше не использует прежние внешние маршруты вместо внутреннего API-контракта.

### Fixed

- Исправлена tenant-фильтрация terminal bindings.
- Согласованы расчёты billing summary, статусов, задолженности и прогнозов после перехода на единый признак активности терминала.
- Мониторинг и отчёты сохраняют выбранный tenant и временной диапазон при повторных запросах.

### Source window

- Проанализированы 7 последних коммитов общей истории: `94083c6`, `5a53bf6`, `8154d1d`, `d1a1412`, `84f233e`, `8ddf98b`, `d563c23`.
- В журнал включены 6 коммитов, фактически затронувших `MenuBuilder`: `94083c6`, `5a53bf6`, `8154d1d`, `d1a1412`, `84f233e`, `8ddf98b`; tools/docs-only коммит `d563c23` исключён из продуктовых изменений.
