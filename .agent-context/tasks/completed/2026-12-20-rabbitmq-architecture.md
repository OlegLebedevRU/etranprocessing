# RabbitMQ 4.4.2 и события PostgreSQL

## Область и контроль

Архитектурный разбор 20 декабря 2026 года по Москве. Исходники etranprocessing f842729 и IoT b6a51fc. Прочитаны код, документация и агрегаты PostgreSQL в транзакциях READ ONLY через SSH. MCP Ops недоступен. Релиз, изменение схем, создание слотов, изменение прав, подключения тестовых клиентов к брокеру и проверка доставки на production в задачу не входили.

## Наблюдения

- На 19 декабря 22:46 UTC оба приложения видят PostgreSQL 18.4, wal_level logical, 0 из 10 слотов занято, max_wal_senders 10, max_slot_wal_keep_size равен -1. У прикладных ролей отсутствует атрибут репликации. Публикаций в обеих БД нет. Разрешение провайдера на отдельную роль и failover слота не проверены.
- В app1 путь core/crud/dev_tasks_repo.py записывает задание в tb_rpc_result_webhooks в исходной транзакции. core/services/rpc_result_webhooks.py читает с блокировкой SKIP LOCKED и держит транзакцию во время HTTP. За 30,05 с по pg_stat_statements вызовы выборки выросли с 6 245 014 до 6 245 044, строки остались на 2, total_exec_time вырос на 1,4 мс. Это время исполнения SQL без сети. Связь с задержкой дерева не установлена.
- В MenuBuilder флаг iot_consumer_enabled выключен. В коде AMQP-подсказка feed при включённом потребителе будит HTTP-чтение. portal_views_v1 уже использует LISTEN для лицензий и админских событий. Отдельная подписка portal.changes.v1 обслуживает короткоживущие обновления браузера.
- IoT владеет техническими событиями tb_remote_session_events. В MenuBuilder обработчик iot_event_consumer проверяет монотонность cursor и уникальность event_id. Нельзя приравнивать автоинкремент к порядку коммитов, позиции WAL или позиции RabbitMQ. Миграциями etran управляет ProcessingBackend.

## Предлагаемая проверка

1. Для RPC сохранить транзакционную запись. Уведомлять обработчик после commit, запускать по ближайшему next_attempt_at и сверять незавершённые после старта, восстановления и по страховочному таймеру. Проверить обрывы, повторную доставку, смену организации, отмену и срок действия. Вариант с уведомлением через core/worker_wake.py уже применяется для инвентаризации.
2. Если потребуется повторное чтение несколькими сервисами, проверить на стенде выборочную публикацию событий сеансов из IoT через Debezium Server и native stream. Проверить изоляцию организаций, задержку, объём WAL, остановку коннектора, истечение retention, переупорядочение параллельных транзакций, дубли и восстановление по event_id. Сравнить множества идентификаторов с источником. Пилот без финансовых операций, команд и воздействия на текущий inbox.
3. Подписки браузера оставить за авторизацией MenuBuilder. Web STOMP рассматривать только для выделенной обезличенной ленты с отдельными правами.

## Первичные материалы

[Релизы](https://github.com/rabbitmq/rabbitmq-server/tree/v4.4.x/release-notes), [Streams](https://www.rabbitmq.com/docs/streams), [протокол Stream](https://www.rabbitmq.com/docs/stream-core-plugin-comparison), [Web STOMP](https://www.rabbitmq.com/docs/web-stomp), [Debezium Server](https://debezium.io/documentation/reference/stable/operations/debezium-server.html), [слоты PostgreSQL](https://www.postgresql.org/docs/18/runtime-config-replication.html).
