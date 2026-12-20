# Бета CI/CD: Git → выделенный builder → registry → production

## Хранение образов и журналов на production

После успешной проверки и записи выпуска `.github/ci/deploy.py` под блокировкой
деплоя очищает локальные образы только выпущенного компонента. Список
`ROTATING` охватывает app1, l4mcp, l4media-ingress, ProcessingBackend и обе
части MenuBuilder. Сохраняются две новейшие сборки, образы моложе семи суток,
текущий и предыдущий выпуск, ссылки Compose и всех контейнеров, включая остановленные.
У frontend предыдущая версия хранится в поле `previous` записи выпуска.
Дополнительные теги и ссылки, включая rollback, исключают образ из очистки.
Удаление идёт по одному локальному digest с `--no-prune` без force.
Registry и тома не затрагиваются. Предупреждение `image retention interrupted`
требует проверки состояния Docker и записей выпуска. Проверенный выпуск остаётся активным.

Для просмотра плана на production из каталога доставленного deployer выполните
`python3 -B -c "import deploy as d; d.preflight(); print({c: len(d.image_plan(c)) for c in sorted(d.ROTATING)})"`.
Перед ручным удалением повторно проверьте список под общей блокировкой `deploy.lock`.

Политика journald задана в [80-etran-retention.conf](../deploy/production/80-etran-retention.conf).
Доставьте файл из проверенного коммита, установите с правами root 0644 в
`/etc/systemd/journald.conf.d/`, проверьте `systemd-analyze cat-config systemd/journald.conf`
и перезапустите `systemd-journald`. Лимиты составляют 512 МиБ и 14 дней.
Архивы могут удаляться раньше при достижении лимита места. Проверьте
`journalctl --disk-usage`. Файловые логи приложений хранятся отдельно.

## Статус

### Выпуск подписок L4Desk (2026-10-03 UTC)

ProcessingBackend, MenuBuilder backend и frontend выпущены адресно из main
`8bb035944e709ace5b53df8d76586a4d596cfe89` по builder → registry → production
pull. Schema029 применена новым PB образом, YooKassa OFF; оба backend health200,
frontend index сверён с registry artifact. ID соседних контейнеров сохранены,
Nginx не перезапускался; timer остаётся inactive. Новые backend digest закреплены
в persistent override и базовом Compose. Точные digests, проверки и ограничения:
[release handoff](../.agent-context/tasks/completed/2026-10-03-l4desk-terminal-subscriptions-release.md).

### Единый порядок доставки серверных владельцев (2026-09-29)

Для собственных сервисов L4D действует один release contract: принятый полный
Git SHA → проверки и build на 176 → уникальный тег в приватном registry →
immutable OCI digest → production pull → Compose override одного сервиса с
`--no-deps --no-build` → health и проверка image ID. При ошибке deployer
возвращает предыдущий образ. Базовые Compose закрепляются по тем же digest и
не содержат `build` для перечисленных ниже сервисов.

> **Источник истины по digest'ам — базовый `compose.yaml` репозитория**
> (обновляется скриптом релиза). Таблица ниже — срез на 2026-09-29,
> приведён для истории выпуска; актуальные digest'ы после релиза подписок
> 2026-10-03 (`8bb0359`) см. в `compose.yaml` (например,
> `processingbackend@sha256:264cc058…`, `menubuilder-backend@sha256:0a67f0ff…`,
> `app1@sha256:ab09311d…`). Сервисы `l4media-*` управляются отдельным
> стеком `l4media/compose.yaml`, а не базовым `compose.yaml`.

| Владелец / контейнер | Источник сборки | Production digest |
| --- | --- | --- |
| ProcessingBackend / `processing-backend` | `etranprocessing` main `7da3e07`, beta launcher | `dev-leo4-ru.cr.cloud.ru/etran/processingbackend@sha256:bc0e5b131b4e47ec43e0695e7f87d8cc3e158bb26756bc2fb88023aa76a75a00` |
| MenuBuilder / `menubuilder-backend` | `etranprocessing` main `434620d`, beta launcher | `dev-leo4-ru.cr.cloud.ru/etran/menubuilder-backend@sha256:6622d49a03570b626c2206783f0c95fbda425d5971164ab12453ba75513356d7` |
| MenuBuilder / `l4mcp` | `etranprocessing` main `7da3e07`, beta launcher | `dev-leo4-ru.cr.cloud.ru/etran/l4mcp@sha256:7dcc28d19286d8ce99aedbdd4ccd2c4492ab0f7d7163416e9d9f947813069f4e` |
| IoT / `app1` | `iot-rpc-rest-app` master `bb661bb`, `deploy/registry_app1.py` | `dev-leo4-ru.cr.cloud.ru/etran/app1@sha256:957b08ce2b3a6ec44514f99c05d55c4e3d1ff4f9f885b86a9da7eadf3bffa36d` |
| Media / `l4media-ingress` | `etranprocessing` main `801186d`, beta launcher | `dev-leo4-ru.cr.cloud.ru/etran/l4media-ingress@sha256:1b9242b290d975e769acd3a35eb5d16a286f91e71b08356458643863c58b1cd7` |
| Media / `l4media-nginx` | `etranprocessing` main `7da3e07`, beta launcher | `dev-leo4-ru.cr.cloud.ru/etran/l4media-nginx@sha256:fb137647e25bed749f1cf87cc0398eb8f072a900b7dfa124222cb9655fe911bd` |
| Media / `l4media-janus` | ранее принятый собственный образ; пересборка только по команде пользователя | `dev-leo4-ru.cr.cloud.ru/l4media-janus@sha256:93265665a92482ec1de2c9571a08d27c87b1dee06efc000f717ed42dfe2438ae` |

`app1` остаётся отдельным Git-репозиторием: его SHA нельзя подменять SHA
`etranprocessing`. Сборочный скрипт IoT проверяет чистый `origin/master`,
locked dependencies, тесты и digest; общий production deployer знает `app1`
только как внешний компонент и не пытается собирать его из другого дерева.
`app1` сам запускает Alembic при старте, поэтому совместимость миграций и
отката образа проверяется до выпуска.

29 сентября `bb661bb` исправил преждевременный `stream_stop` при отключении
управления общим video lease. Builder опубликовал immutable digest из чистого
IoT master, production deployer сменил только `app1`, проверил revision label,
health и image ID. В браузерном HD-сеансе 1000009 после отключения input WS
поток сохранил свежий RTP и keepalive 200 более 40 с, затем штатный stop
завершил видео. Подробный timeline — в
`.agent-context/tasks/active/2026-09-29-medium-hd-l4desk-input.md`.

Frontend `dist` по решению пользователя остаётся отдельным статическим
артефактом. `nginx-default` и `nginx-mutual-legacy` — инфраструктурные proxy,
а RabbitMQ/Redis — сторонние образы; они не входят в матрицу владельцев L4D.
Пересборка Janus не входит в обычный выпуск.

Для повторного релиза `etranprocessing` использовать адресный `--component`
launcher; IoT выпускать из его master по `docs/manual-app1-deploy-runbook.md`.
После любого release сверять digest, revision label, здоровье контейнера и
неизменность соседних контейнеров. Старый `up --build` для этих владельцев
не применять.

### Зафиксированный выпуск L4D MenuBuilder backend (2026-09-28 UTC)

- Источник: принятый `main`, commit
  `2dd1473b37b545ae8caa745f81ff2d6c33bb426f` (post-18E и Alembic 028).
- Сборка и публикация: builder 176.108.247.249, launcher `--component
  menubuilder-backend --build-only`, затем штатный `--component menubuilder-backend`.
- Уникальный тег:
  `2dd1473b37b545ae8caa745f81ff2d6c33bb426f-20260928T213756884255Z`.
- Immutable production image:
  `dev-leo4-ru.cr.cloud.ru/etran/menubuilder-backend@sha256:0a67f0ffd0326c2ed968b3e42d2cdd7728b4dd4df5c71582e059c061edbf5c89`.
- Проверено: 28 CI-тестов, 565 backend-тестов, Ruff/Pyright, registry digest,
  revision label и image ID запущенного контейнера, schema guard 028,
  `/openapi.json` 200, браузерный `/api/auth/me` и список терминалов 200.
- Production override: `/home/user1/.etran-ci/user1-images.json` указывает на
  этот digest. Базовый Compose закреплён на том же digest без `build`.
  Frontend остаётся отдельным `dist`, registry для него не обязателен.
- `etran-beta.timer` на момент выпуска был disabled/inactive: публикация и деплой
  выполнены адресным ручным запуском launcher; автоматическое наблюдение не
  включалось (с 2026-10-04 systemd-юниты выпилены из поставки полностью).

### Исторический ввод beta-контура (2026-09-11 UTC)

Бета-сценарий был установлен и проверен end-to-end; тогда `etran-beta.timer`
был enabled/active, запуск службы завершился с `Result=success` и
`ExecMainStatus=0`, без повторных сборок при неизменном коде.

- Установленный launcher: `52e93a952defdca8eaa05b26dfb734db7c0697d5`.
- Последний выпуск MenuBuilder backend / worker:
  `cd5658c68561b01e283705435fd6e64a13646d13`.
- Production image:
  `dev-leo4-ru.cr.cloud.ru/etran/menubuilder-backend@sha256:af7e054da54eafd71c2ca1e1931ef136a68ccbed3ce91c6718dad73299cedb03`.
- Проверены HTTP health, работа контейнера, restart-count=0; девять соседних
  контейнеров не пересоздавались. Повторный build-only переиспользовал digest.
- Все пять образов `52e93a9` собраны/опубликованы; остальные четыре компонента
  проверены только в build-only режиме, их production-версии не менялись.
- Проверки: 28 CI-тестов, 106 ProcessingBackend, 278 MenuBuilder, 13 frontend,
  ingress `make test`, production frontend build, Ruff и Pyright.

При Linux-проверке исправлен неполный sparse checkout (отсутствовала proxy
fixture ProcessingBackend): добавлен регрессионный тест, все проверки повторены.
Первое наблюдение начинается с `cd5658c` для ещё не выпущенных компонентов;
это не выдаётся за их фактическую production-версию.

## Контракт и версии

- Репозиторий: `https://github.com/OlegLebedevRU/etranprocessing.git`, только `main`.
- Builder: **176.108.247.249**, администрирование `user1`, исполнение `github-runner`.
- Production: **87.242.100.34**, `user1`, Docker через `sudo -n`.
- Registry: `dev-leo4-ru.cr.cloud.ru/etran`.
- Оркестрация: ручной адресный запуск launcher; без GitHub Actions/API/биллинга CI.
  systemd-юниты `etran-beta.service`/`etran-beta.timer` выпилены из поставки
  (2026-10-04), автоматический опрос ветки не используется.
- Источник выпуска — принятый `main`; изменения проверяются при каждом ручном
  запуске. Публичный listener не создаётся.
- Worker и deploy-скрипт исполняются из checkout точного commit main. Установленный
  launcher — отдельная минимальная часть, его SHA записывается в `/opt/etran-beta/installed-revision`.
- Образ получает уникальный тег `<полный-Git-SHA>-<UTC-build-id>`. Тег `latest`
  не используется; тег конкретной попытки не перезаписывается.
- JSON артефакта связывает компонент, SHA кода/worker/установленного launcher,
  тег, digest и время сборки.
  Деплой принимает **digest**; label revision и ID работающего образа проверяются.
- При повторе того же SHA используется ранее опубликованный digest, а не новая
  сборка. Если registry push завершился, но ответ/локальная запись потерялись,
  повторная сборка получает новый build-id, не перетирая предыдущий тег.

Python runtime-зависимости устанавливаются через `uv sync --locked --no-dev --no-editable`.
`uv.lock` обоих backend и `package-lock.json` frontend входят в Git. Frontend
Dockerfile выполняет `npm ci`, `npm test` и production build; `vitest` явно
зафиксирован в devDependencies, а не берётся из остаточного node_modules.
Базовые образы зафиксированы linux/amd64 digest. Buildx 0.37.1 и uv 0.12.5
скачиваются с проверкой SHA256 из `deploy/beta/versions.json`.
Это предсказуемая идентичность выпуска, не обещание побайтово одинаковой
пересборки: build-system requirements Python и системные пакеты ingress пока не
зафиксированы отдельным snapshot package repository.

## Выбор компонентов и повтор после ошибки

Переиспользуется `.github/ci/components.py`: пять образов, `shared/` выбирает оба
backend; `.github/ci`, `deploy/beta` и корневой `.dockerignore` затрагивают все.
Только Markdown не вызывает выпуск. Выпуски последовательные: ProcessingBackend
перед MenuBuilder. Ошибка останавливает текущий цикл и повторяется ручным
запуском позднее.

База сравнения — последний **успешно развёрнутый** SHA каждого компонента.
Checkpoint изменяется только после успешного удалённого деплоя; build-only его
не меняет. Ошибка не теряет накопившиеся commits. Совпадающий SHA не запускается снова.

`--initialize` один раз фиксирует bootstrap SHA без фиктивного деплоя:
до первого управляемого выпуска остальные компоненты сравниваются с ним.
Это граница начала наблюдения, **не утверждение**, что старые production-образы
собраны из этого commit. Первый MenuBuilder выпускается явно. Остальные затем
выбираются изменениями либо ручным запуском.

После опытного выпуска `--start-monitoring` один раз фиксирует начало
автоматического наблюдения для ещё не выпущенных компонентов. Он сохраняет
все реальные releases и первоначальный bootstrap SHA, допускает между bootstrap
и стартом только CI-скрипты/документацию и отвергает любые изменения приложений.
Так исправление самого сборщика при вводе не запускает непрошенный выпуск всех
сервисов. Повторная установка baseline запрещена; без этого шага auto-run закрыт.
Уже выпущенный MenuBuilder всегда сравнивается с его настоящим release SHA.

`builder.lock` защищает от параллельных ручных запусков. Production имеет
дополнительный lock. Состояние записывается атомарно с fsync.

## Файлы установки для согласования

Все кодовые файлы ниже поставляются из одного reviewed commit, без ручных
серверных правок исходников. Установщик `deploy/beta/install.py` не устанавливает
systemd-юниты; релизы запускаются вручную через launcher.

| Builder: серверный путь | Источник/назначение |
| --- | --- |
| `/opt/etran-beta/launcher.py` | `deploy/beta/launcher.py`, root-owned 644 |
| `/opt/etran-beta/versions.json` | версии инструментов из того же commit |
| `/opt/etran-beta/installed-revision` | полный SHA установленного launcher |
| `/home/github-runner/.docker/cli-plugins/docker-buildx` | проверенный бинарник Buildx |
| `/home/github-runner/.local/bin/uv` | проверенный бинарник uv |
| `/home/github-runner/etran-ci/keys/deploy` | отдельный закрытый ключ, 600; НЕ в Git |
| `/home/github-runner/etran-ci/keys/known_hosts` | ранее проверенный ED25519 host key production |
| `/home/github-runner/etran-ci/` | служебные Git worktree, состояния, артефакты и кэш, 700 |

Запуск релиза выполняется вручную от имени `github-runner`:
`sudo -n -u github-runner -H python3 /opt/etran-beta/launcher.py --component <component>`.

Production: добавить **только одну строку**, сохранив все прежние ключи,
в `/home/user1/.ssh/authorized_keys`:

```text
restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFHkqt27oxPDykc9f79h7r2VtWHDWQZUtGk2qXK8DtsD etran-beta-deploy
```

Это разовая настройка доступа, не файл образа. `restrict` запрещает forwarding
и PTY, но разрешает выполнение команд пользователя и его Docker sudo-права.
Старый ключ GitHub не удаляется автоматически; GitHub Actions workflow
(`.github/workflows/build-image.yml`) удалён из репозитория 2026-10-04, рудиментов
этого пути в репозитории больше нет. При последующих деплоях `.ssh` и runtime
`.env` не перезаписываются.

Закрытый ключ подготовлен локально в `.beta-ci-secrets/` (Git ignore, ограниченный
ACL) и после доставки должен быть удалён вместе с временной серверной копией.
Секреты не включать в tar исходников или git add; `git add .` для bootstrap запрещён.
Временный установочный каталог сервера должен быть 700, файлы ключей — 600.

## Порядок доставки после подтверждения

1. Локальные тесты и проверка diff; commit/push согласованных файлов (без секретов).
2. Из **этого SHA** подготовить архив `deploy/beta` и доставить через scp на builder
   в закрытый `/home/user1/etran-beta-bootstrap/`. Передать ключ отдельно по SSH
   под именем `deploy-key` (имя `deploy` занято каталогом исходников архива).
3. Выполнить на builder из этого каталога:

```sh
sudo python3 deploy/beta/install.py --revision <SHA> --deploy-key deploy-key --known-hosts known_hosts
```

4. На production доставить только `authorize_key.py` и публичный `deploy.pub`,
   выполнить под `user1`: `python3 authorize_key.py deploy.pub`. Удалить временные
   установочные файлы, созданные этой операцией, без затрагивания старых файлов.
5. Проверить SSH builder → production с отдельными `IdentityFile` и
   `UserKnownHostsFile`, обязательно `BatchMode=yes`, `StrictHostKeyChecking=yes`.
6. Инициализировать наблюдение и провести первый выпуск:

```powershell
ssh -n -i d:\.ssh\free-tier-cloud_ru user1@176.108.247.249 "sudo -n -u github-runner -H python3 /opt/etran-beta/launcher.py --initialize"
ssh -n -i d:\.ssh\free-tier-cloud_ru user1@176.108.247.249 "sudo -n -u github-runner -H python3 /opt/etran-beta/launcher.py --component menubuilder-backend"
```

7. Проверить registry digest, health API, revision контейнера и неизменность ID
   соседних сервисов. Автоматическое наблюдение (`--start-monitoring`) и
   `etran-beta.timer` не используются: systemd-юниты выпилены, все релизы —
   ручные адресные запуски launcher.

Приватный Git доступ при необходимости задаётся отдельно read-only deploy key;
при preflight репозиторий успешно читался без GitHub Actions. Registry credentials
должны быть доступны `docker` пользователя `github-runner` на builder и `sudo docker`
на production. Их наличие проверяется фактическим push/pull, не чтением секретов.
Если авторизация отсутствует, остановиться и запросить настройку у владельца.

## Эксплуатация

```powershell
# Только сборка/публикация без деплоя
ssh -n -i d:\.ssh\free-tier-cloud_ru user1@176.108.247.249 "sudo -n -u github-runner -H python3 /opt/etran-beta/launcher.py --component menubuilder-frontend --build-only"
# Последние успешные релизы и опубликованные образы (журналы на builder)
ssh -n -i d:\.ssh\free-tier-cloud_ru user1@176.108.247.249 "sudo -n -u github-runner -H tail -n 20 /home/github-runner/etran-ci/releases.jsonl; sudo -n -u github-runner -H ls -t /home/github-runner/etran-ci/artifacts/menubuilder-frontend | head -n 5"
```

В builder `state.json` хранит успешные releases, `artifacts/<component>/<SHA>.json`
— опубликованные образы, `releases.jsonl` — журнал успешных деплоев. Вывод
сценария идёт в терминал запуска (ручной адресный запуск).

Установленные launcher/версии инструментов обновляются отдельной
согласованной установкой из нового commit. Worker всегда берётся из текущего
main; нельзя менять его непосредственно на сервере. Иные уже существующие
версии инструментов установщик не перезаписывает молча.

Builder требует >=800 MiB свободной RAM, >=2 GiB диска и usage <90%; BuildKit
ограничен 1536 MiB, свой кэш — 1 GiB. Проверки относятся к отдельному namespace
`etran-beta`; существующие образы/контейнеры не удаляются через общий prune.
Git worktree, артефакты и uv cache пока требуют плановой ручной retention-политики;
при заполнении диска pipeline остановится, а не удалит чужие данные.

Production-деплой переиспользует `.github/ci/deploy.py`: pull по digest, image
override вместо замены базового Compose, `--no-deps --no-build --pull never`,
health-check и попытка отката образа при ошибке. Автоматический downgrade БД
запрещён; миграции ProcessingBackend должны быть обратно совместимыми.
Frontend обновляет assets до `index.html`, сохраняет старые assets и не
перезапускает общий Nginx. Маршруты l4media существуют только в рамках сессий ingress. Конфигурация Janus, `.env` и сертификаты
автоматически не доставляются.

Ручной откат образа: вернуть в override/базовый Compose digest предыдущего
образа и выполнить `up -d --no-deps --no-build` для затронутого сервиса;
после отката согласовать checkpoint builder (`state.json`) с выбранной
версией, чтобы очередной ручной выпуск не вернул нежелательный образ.
