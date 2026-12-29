# L4Desk. Удалённая поддержка прямо из браузера

Редакция для локального просмотра от 29 декабря 2026 года. Владелец страницы и приёма заявок — l4desk-landing. Портал служит источником интерфейса. В этом цикле его код и данные не менялись.

## Два пути посетителя

- Инженер открывает рабочий стол, консоль или чат на первом экране. Из галереи доступны файлы и внешний клиент через L4MCP. На видеостене можно переключить примеры экранов и камер. Регистрация ведёт в самостоятельный пилот Windows до 10 ПК.
- Партнёр или заказчик показывает частую заявку. Ведущий инженер формулирует проверку, мы согласуем её границы, разрабатываем расширение и проверяем на пилотных ПК. Результат можно повторить силами первой линии. Сценарий остаётся в компании при росте команды и подключении следующих клиентов.

Встроенный чат показывает срок сертификата. Оператор сам запускает диагностику Windows и выбирает, добавить ли показатели к вопросу. Сведения о передаче данных в Yandex AI Studio остаются в интерфейсе и FAQ. Прикладные проверки для 1С, печати, поддержки сотрудников и разработчиков ПО приведены как примеры заказной разработки. На странице нет обещания автоматического обучения по переписке, готового модуля 1С или массового исполнения действий.

Просмотр IP-камер зависит от совместимости оборудования. Сбор серии фото по событиям обсуждается отдельно. Возможную передачу выбранных кадров в модель нужно согласовать с заказчиком, включая состав, хранение и доступ. Одинаковая функциональность Windows, Linux и FreeRTOS не заявлена.

## Заявки и выпуск

Кнопки выбора сценария подставляют тему и пример обращения. Ручной текст сохраняется. `contact/server.py` проверяет тему по закрытому списку, согласие и CAPTCHA. Для публикации сначала обновить обработчик с расширенным списком, затем статику. Старые темы сохранены для совместимости. При откате вернуть старую статику первой.

Перед выпуском проверить в Метрике цели `custom_ai_interest`, `camera_interest`, `enterprise_interest`, `overview_play`, `register_click` и `lead_sent`. В коде отправляются имена целей без содержимого формы. Оценивать отдельно интерес, обращения и реальные пилоты. На первых пилотах записать время диагностики, долю заявок, решённых первой линией, и частоту передачи экспертам. По итогам выбрать следующий сценарий для тиражирования.

## Материалы и монтаж

- В `site/images/studio/` сохранены изображения рабочего стола, консоли, файлов, MCP и двух видеостен. Предыдущий ролик сохранён, плеер загружает только новый по клику.
- `materials/screenshots/assistant-demo.png` снят с локальной копии панели открытого портала. История, номер устройства и даты заменены до снимка. Панель в `materials/tour/windows-demo.png` воспроизводит компонент диагностики с учебными показателями. Реальные диалоги, секреты и сведения о клиентах не использовались в генерации.
- Для `expertise` и `camera-series` созданы две оригинальные иллюстрации и WebP на 648 и 1296 пикселей. Запросы приведены ниже.
- В `site/images/studio/support-tour.mp4` 77 секунд видео H.264, 1600 × 900 при 24 кадрах/с. Звук AAC, моно 48 кГц. Русская речь синтезирована одним одобренным голосом Sound, смонтирована по фразам, громкость выровнена. В некоторых переходах слышна разница интонации. Рядом находятся постер JPG и русские субтитры VTT.

| Время | Эпизод |
|---|---|
| 00:00 | Накладные не печатаются, инженер открывает экран клиента |
| 00:12 | Проверка службы печати в консоли |
| 00:17 | Оперативная память, диски и выбор сводки для вопроса в чате |
| 00:33 | Пример обращения в поддержку 1С, работа с экспертом и сводка для первой линии |
| 00:54 | Видеостена, камеры и пример сбора кадров при разгрузке |
| 01:09 | Бесплатный пилот и разработка своего ассистента |

Для редактирования нужен Node.js 24, `@napi-rs/canvas` 1.2.1, шрифты Segoe UI и Consolas, FFmpeg с libx264. Зависимости монтажа не участвуют в сборке сайта. Из каталога лендинга можно проверить кадры в PowerShell.

```powershell
npm install --prefix .preview/landing-assets --no-save @napi-rs/canvas@1.2.1
$env:NODE_PATH = (Resolve-Path .preview/landing-assets/node_modules).Path
node materials/tour/render.cjs test
```

Команда `node materials/tour/render.cjs` собирает постер и ролик в `.preview/`, используя звуковую дорожку из опубликованного в дереве исходников MP4. Можно передать путь к FFmpeg первым аргументом и подготовленный WAV вторым. После изменений сверить раскадровку, звук, субтитры и длительность на кнопке. В сайт переносить только проверенные файлы.

## Передача и проверки

Локально проверены сборка через `docker/build.mjs`, синтаксис JavaScript, 12 тестов формы, Ruff и Pyright для изменённых файлов Python. В Chrome проверены сетка на 12 ширинах от 320 до 1920, навигация, галерея, видеостена, четыре сценария, сохранение черновика, локальная CAPTCHA, декодирование видео и 21 реплика субтитров. FFmpeg полностью декодировал обзор. Предпросмотр не отправляет почту. Публикация, обращения к реальному почтовому шлюзу, внешняя CAPTCHA и цели в боевой Метрике не проверялись.

## Запросы для иллюстраций

### Опыт команды

A beautiful carefully art-directed premium 3D editorial illustration for an enterprise IT product, landscape 3:2, full bleed. A small exquisite handcrafted miniature diorama on seamless deep midnight navy blue studio background and floor (#091935) with soft contact shadows and subtle soft pool of blue light. Scene telling knowledge transfer: at LEFT a miniature stylized young senior support engineer with dark wavy brown hair, short beard, wearing a vibrant cobalt blue sweater and headset, seated at a tiny midnight work desk studying his open silver laptop. At CENTER a large upright rounded translucent pale cyan glass manual with three precise green checkmarks beside three simple embossed navy strokes, a second page behind it, and one small glowing four-point blue diamond sparkle. At RIGHT two slightly smaller IT colleagues a woman and man at their own separate matching desks facing the manual using open laptops. Fine glowing mint fiber optic cables traced along the tabletop floor run from the left desk into the central checklist manual and branch to the two colleagues' laptops on right. Subtle miniature office details like one potted plant. Slightly overhead isometric view like a gorgeous scale model shot on a professional macro lens, all figures readable. Friendly stylized faces, sophisticated physically based tactile materials, fabric knits, matte soft plastic and translucent glass. Disciplined palette deep navy, royal blue, pale ice, small accents aqua, warm skin tones. Hero objects fill frame, keep every element fully inside the image. No text or lettering whatsoever, no typographic elements, no watermark, no robot, no background room.

### Камера и серия снимков

A beautiful carefully art-directed premium 3D editorial illustration for an enterprise IT product, landscape 3:2, full bleed. An exquisite miniature product diorama on seamless very pale powder blue studio floor and background (#eaf3ff), soft contact shadows and delicate blue light. Left: a single big detailed modern white bullet IP security camera on a small white pivot stand with obsidian black circular face, glossy blue glass lens, one tiny mint indicator, facing towards the viewer to the right. Right of it three overlapping slightly fanned out, but readable, thick instant photo cards with white borders, showing three miniature 3D views of the same contemporary warehouse loading dock with blue roller shutters, wooden pallet and orange cardboard parcels at different moments: closed empty, boxes arriving, full pallet. Main front photo sharp and dominant. A slender curved blue cable extends from camera to beneath the cards. A tiny cobalt blue clock dial on the floor in front of the photos. Strong balanced simple composition, high end industrial design, soft rounded corners, photorealistic matte ceramic plastic and glass, rich royal blue accents, ice, navy. Slightly overhead isometric view like a gorgeous scale model shot on a professional macro lens, all objects clear, visually sophisticated. Objects fill canvas with a little breathing room on all sides. Absolutely NO text, no numbers, no labels, no watermarks, no people, no interface, no frame.
