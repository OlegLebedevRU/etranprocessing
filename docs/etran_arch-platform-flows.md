# LEO4 и Etran. Архитектура и сетевые потоки

[Документация](README.md) · [Эксплуатация](ops_run-production-stack.md) · [Порты](#порты)

| Что нужно проследить | Схема |
| --- | --- |
| Команда от приложения до устройства и обратно | [Ядро IoT](#ядро-iot) |
| Границы ответственности сервисов | [Серверная часть](#серверная-часть) |
| Подключение агентов и камер | [Устройства](#устройства) |
| Общий маршрут с разбивкой по цветам | [Четыре потока](#четыре-потока) |

## Ядро IoT

Приложение создаёт задачу через REST. Ядро сохраняет её и отправляет анонс.
Устройство запрашивает параметры, выполняет команду и возвращает результат.
После сохранения ядро подтверждает приём. Приложение может запросить результат
по идентификатору задачи или получить вебхук.

```mermaid
flowchart TB
    Client["Приложения и интеграции"]
    Core["app1 · FastAPI и FastStream"]
    Client -->|REST API| Core
    Core -->|Вебхуки| Client
    Core <--> PG[("PostgreSQL IoT")]
    Core <--> Cache[("Redis")]
    Core <-->|AMQP| MQ["RabbitMQ"]
    MQ <-->|MQTT 5 с mTLS| Device["Устройства и агенты"]
```

Ответ RPC подтверждает результат выполнения команды. Событие датчика даёт
независимое подтверждение. Например, после команды открытия замка датчик
может отдельно сообщить, что дверь открылась.

[REST API](https://github.com/OlegLebedevRU/iot-rpc-rest-app/blob/master/docs/rest-api.md) · [Обмен RPC](https://github.com/OlegLebedevRU/iot-rpc-rest-app/blob/master/docs/mqtt-rpc-protocol.md)

## Серверная часть

MenuBuilder проверяет пользователя, организацию и права. За аренду устройства
и доставку команд отвечает app1. ProcessingBackend принимает платежи терминалов
и выпускает сертификаты. Подсистема l4media принимает и передаёт видео.

```mermaid
flowchart TB
    Browser["Браузер оператора"] <-->|HTTPS и WSS| Portal["MenuBuilder"]
    Portal <--> E[("PostgreSQL Etran")]
    PB["ProcessingBackend"] <--> E
    Portal <-->|HTTP и WS| App["app1 · IoT"]
    App <-->|AMQP| Broker["RabbitMQ"]
    Broker -.->|Изменения портала| Portal
    Broker <-->|MQTT 5| T["Терминал"]
    T -->|Платежи| PB
    T -->|Видео| Media["l4media · ingress"]
    Media -->|RTP и RTCP| J["Janus"]
    J -->|WebRTC| Screen["Видео в браузере оператора"]
```

Браузер показан на входе и выходе одного сеанса. Для консоли он открывает
отдельный WebSocket к app1 через Nginx. Перед подключением Nginx запрашивает
допуск у MenuBuilder. Сигнализация Janus использует ещё один WebSocket.
Успешный ответ на START сам по себе не подтверждает поступление кадров.

[Маршруты Nginx](../nginx-configs/port_3000.conf) · [Архитектура l4media](../l4media/ARCHITECTURE.md)

## Устройства

### Windows

Оба агента используют локальный Mosquitto. l4desk управляет вводом и захватом
экрана или камеры. l4con запускает CMD или PowerShell и передаёт вывод через
MQTT. Платёжное ПО обращается к процессингу отдельно.

```mermaid
flowchart TB
    Q["RabbitMQ"] <-->|MQTT 5 · mTLS 8883| M["Mosquitto"]
    M <-->|Ввод · MQTT 1883| D["l4desk"]
    M <-->|RPC и вывод · MQTT 1883| C["l4con"]
    D -->|Запуск| F["FFmpeg"]
    F -->|UDP 5004 и 5005| L["leo4proxy"]
    L -->|L4RTP/1 · mTLS 8443| V["l4media"]
    Pay["Платёжное ПО"] -->|HTTPS · mTLS 443| PB["ProcessingBackend"]
    linkStyle 0,1 stroke:#3182ce,stroke-width:3px
    linkStyle 2 stroke:#a855f7,stroke-width:3px
    linkStyle 3,4,5 stroke:#16a34a,stroke-width:3px
    linkStyle 6 stroke:#ea7517,stroke-width:3px
```

[l4desk](../tools/l4desk/README.md) · [l4con](../tools/l4con/README.md)

### SIPLite

У ESP32 собственный клиент MQTT. При включённой камере SIPLite получает
локальный поток по RTSP и передаёт его в l4media.

```mermaid
flowchart TB
    Q["RabbitMQ"] <-->|MQTT 5 · mTLS 8883| S["SIPLite · ESP32"]
    Cam["IP-камера"] -->|RTSP · TCP 554| S
    S -->|L4RTP/1 · mTLS 8443| V["l4media"]
    S <-->|CHECK / SETUP · HTTPS 443| PB["ProcessingBackend"]
    linkStyle 0 stroke:#3182ce,stroke-width:3px
    linkStyle 1,2 stroke:#16a34a,stroke-width:3px
    linkStyle 3 stroke:#ea7517,stroke-width:3px
```

[Камера SIPLite](https://github.com/OlegLebedevRU/siplite/blob/master/docs/camera-runtime.md) · [Приём в l4media](etran_arch-siplite-camera-media-reader.md)

### Raspberry Pi 4

В режиме с мостом на одном Linux-терминале работают pi-camera и pi-console.
Мост разделяет их топики и поддерживает одно внешнее MQTT-соединение.
pi-console выполняет только операции из каталога диагностики. В прямом
режиме камера подключается к брокеру самостоятельно, без консоли.

```mermaid
flowchart TB
    Q["RabbitMQ"] <-->|MQTT 5 · mTLS 8883| M["pi-bridge и Mosquitto"]
    M <-->|CTL · MQTT 18883| C["pi-camera · CSI"]
    M <-->|RPC и вывод · MQTT 18883| D["pi-console"]
    C -->|H.264 · mTLS 8443| V["l4media"]
    A["Активация Pi"] <-->|CHECK / SETUP · HTTPS 443| PB["ProcessingBackend"]
    linkStyle 0,1 stroke:#3182ce,stroke-width:3px
    linkStyle 2 stroke:#a855f7,stroke-width:3px
    linkStyle 3 stroke:#16a34a,stroke-width:3px
    linkStyle 4 stroke:#ea7517,stroke-width:3px
```

[Камера, MQTT-мост и Linux-консоль](https://github.com/OlegLebedevRU/raspberry/blob/main/pi-camera/README.md)

## Четыре потока

🔵 Управление · 🟢 Видео и его сигнализация · 🟣 Консоль · 🟠 Процессинг и сертификаты

Цвет показывает назначение сообщений. Параллельные линии управления и консоли
между брокером и терминалом обозначают общий транспорт. У SIPLite на этой схеме
показаны управление и видео. Консоль относится к Windows и Raspberry Pi.

```mermaid
flowchart TB
    B["Браузер"] <-->|Портал · WSS 3000| P["MenuBuilder"]
    P <-->|HTTP и WS 8000| A["app1"]
    A <-->|RPC · AMQP 5672| Q["RabbitMQ"]
    Q <-->|Управление · MQTT 8883| T["Windows · SIPLite · Pi 4"]
    B <-->|Консоль · WSS 3000| A
    A <-->|Вывод · AMQP 5672| Q
    Q <-->|Консоль · MQTT 8883| T
    T <-->|HTTPS 443| H["ProcessingBackend"]
    T -->|Видео · mTLS 8443| N["l4media · Nginx"]
    N -->|TCP 9000| I["Ingress"]
    I -->|RTP и RTCP · UDP| J["Janus"]
    J -->|SRTP · UDP 20000–20100| V["Тот же браузер"]
    V <-->|Сигнализация · WSS 3000| J
    linkStyle 0,1,2,3 stroke:#3182ce,stroke-width:3px
    linkStyle 4,5,6 stroke:#a855f7,stroke-width:3px
    linkStyle 7 stroke:#ea7517,stroke-width:3px
    linkStyle 8,9,10,11,12 stroke:#16a34a,stroke-width:3px
```

## Порты

Порты указаны со стороны принимающего сервиса. Внешние и внутренние порты
могут совпадать у разных узлов. Таблица описывает маршруты из конфигураций
и не задаёт правила открытия портов в Интернет.

| Внешний маршрут | Протокол и порт | Назначение |
| --- | --- | --- |
| Приложение → IoT | HTTPS 443 | REST API. Для обратного вебхука порт задаёт получатель |
| Браузер → Nginx портала | HTTPS и WSS 3000 | Портал, диагностика и сигнализация Janus идут по разным путям |
| Устройства → RabbitMQ | MQTT 5 с mTLS 8883 | Команды, ответы, события и вывод консоли |
| Терминал → шлюз процессинга | HTTPS 443 | Платежи с mTLS. Первичная регистрация использует PIN и CSR |
| Источник видео → l4media | TCP с mTLS 8443 | Приём видеопотока |
| Браузер ↔ Janus | WebRTC, UDP 20000–20100 | Диапазон Janus для медиаданных |

| Внутренний маршрут | Протокол и порт |
| --- | --- |
| Nginx → MenuBuilder, app1 или ProcessingBackend | HTTP 8000, для WebSocket портала и диагностики WS 8000 |
| MenuBuilder → app1 | HTTP и WS 8000 |
| Nginx → Janus | WS 8188 через внешний путь `/janus-ws` |
| Сервисы → RabbitMQ | AMQP 5672 |
| Сервисы → PostgreSQL / Redis | TCP 5432 / 6379 |
| l4media Nginx → ingress | TCP 9000 |
| Ingress → Janus | RTP и RTCP по UDP, пара портов назначается сеансу |

| На устройстве или в его локальной сети | Протокол и порт |
| --- | --- |
| l4desk и l4con → Mosquitto | MQTT 1883 на localhost |
| FFmpeg → leo4proxy | RTP UDP 5004 и RTCP UDP 5005 на localhost |
| pi-camera и pi-console → Mosquitto | MQTT 18883 на localhost |
| SIPLite → IP-камера | RTSP по TCP 554 |

Для рабочего шлюза процессинга указан порт 443 из [регламента эксплуатации](ops_run-devops-runbook.md).
Порт 4443 встречается в [примерах для разработки](etran_dev-quickstart.md).
Параметры видео см. в [описании l4media](../l4media/README.md) и
[конфигурации Janus](../l4media/janus/janus.jcfg).
