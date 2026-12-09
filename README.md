# WashSlot — Telegram Mini App для прачечной общежития

[![Node.js](https://img.shields.io/badge/Node.js-22.13%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Cloudflare Workers + D1](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![Telegram Mini App](https://img.shields.io/badge/Telegram-Mini%20App-26A5E4?logo=telegram&logoColor=white)](https://core.telegram.org/bots/webapps)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Веб-приложение внутри Telegram (Telegram Mini App) для записи на стиральные машины в общежитии. Работает бесплатно на **Cloudflare Workers + D1** (без сторонних runtime-зависимостей и без отдельного сервера), поддерживает несколько машинок, квоты с ночными безлимитными часами, умный поиск свободных окон, уведомления о «горящих слотах», связь с соседями по очереди и интерактивный калькулятор длительности стирки.

> **English Summary:** **WashSlot** is a lightweight, zero-runtime-dependency **Telegram Mini App** for managing shared laundry machines in a student dormitory, running on the free tier of **Cloudflare Workers + D1 (SQLite)**. Features 30-minute slot scheduling across multiple machines, cross-midnight bookings, daily quotas with tax-free night hours (`00:00–04:00`), atomic reschedule/cancel with conflict protection, neighbor contact via bot, smart free-window finder & watch subscriptions with 1-tap booking offers and hot-slot cancellation alerts, an interactive wash-time calculator, a local `node:sqlite` demo server (`npm run demo`), and a full `node:test` suite (`npm test`).

---

## Скриншоты

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/01-schedule.png" width="220" alt="Расписание и выбор машинки"><br>
      <sub><b>Расписание и выбор машинки</b></sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/02-selection.png" width="220" alt="Выбор слотов и панель бронирования"><br>
      <sub><b>Выбор слотов и панель бронирования</b></sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/03-bookings.png" width="220" alt="Мои записи и связь с соседями"><br>
      <sub><b>Мои записи и связь с соседями</b></sub>
    </td>
  </tr>
  <tr>
    <td align="center" colspan="3">
      <table>
        <tr>
          <td align="center">
            <img src="docs/screenshots/04-calculator.png" width="220" alt="Калькулятор длительности стирки (Gorenje)"><br>
            <sub><b>Калькулятор длительности стирки (Gorenje)</b></sub>
          </td>
          <td align="center">
            <img src="docs/screenshots/05-finder.png" width="220" alt="Умный поиск свободного окна и подписка"><br>
            <sub><b>Умный поиск свободного окна и подписка</b></sub>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>

---

## Возможности

- **Расписание и бронирование:** 48 получасовых слотов в сутки (`00:00–24:00`), запись до 4 часов (8 квотируемых слотов) за раз и сквозное бронирование через полночь. Атомарное создание, перенос и отмена записей в D1 с защитой от одновременного перезаписывания (ревизии записей и уникальные ограничения слотов).
- **Квоты, ночные часы и служебный день:** суточный лимит 4 часа (8 слотов) на пользователя, ночные «безлимитные» часы **`00:00–04:00`** (не расходуют дневную квоту), горизонт планирования на 14 дней вперёд и автоматическая блокировка служебного дня (1-е число каждого месяца).
- **Несколько стиральных машин:** поддержка произвольного числа машин в БД. В готовом примере настроены 2 машинки (**3 этаж** и **5 этаж**), пользователь может выбрать машинку по умолчанию.
- **Связь с соседями по очереди:** из карточки своей записи можно написать соседу до или после вас через Telegram-бота (с антиспам-кулдауном 5 минут), не раскрывая личные контакты заранее.
- **Умный поиск окна, подписки и «горящие слоты»:**
  - поиск свободного окна нужной длительности (**«Найти окно»**) по конкретной машинке или по любой;
  - подписки на появление свободного окна с учётом тихих часов (**`23:00–08:00`**) и бронированием в 1 нажатие прямо из уведомления бота;
  - уведомления о **«горящих слотах»** — если кто-то отменяет ближайшую запись (от 1 часа в пределах 24 часов), подписанные жильцы получают алерт.
- **Справочник программ и калькулятор времени стирки:**
  - для 3-го этажа — проверенная таблица программ (до 6 кг, отжим до 800 об/мин);
  - для 5-го этажа (**Gorenje G200 SimpliCare**, до 9 кг) — интерактивный калькулятор длительности с учётом температуры, ускорения TimeSave, пара, отжима и доп. опций;
  - встроенная отправка отчётов о расхождении времени стирки и баг-репортов (сохраняются в D1 и при указании `ADMIN_TELEGRAM_ID` дублируются администратору в Telegram).
- **Локальное демо и тесты без внешних зависимостей:** `npm run demo` запускает настоящий `src/worker.js` поверх встроенного в Node.js `node:sqlite` (in-memory) с подписанным `initData` и моком Telegram Bot API; `npm test` прогоняет набор автотестов на встроенном `node:test`.

---

## Требования и быстрый локальный запуск

- **Node.js 22.13+** (требуется для встроенного модуля `node:sqlite` без экспериментальных флагов и синтаксиса `import ... with { type: 'json' }`).

Для локального запуска демо и тестов установка зависимостей (`npm install`) **не требуется**:

```bash
# Запустить автотесты (node --test src/tests/booking.test.js)
npm test

# Запустить локальный демо-сервер (node demo.js)
npm run demo
```

После запуска демо откройте в браузере **`http://localhost:8787`** — поднимется реальный воркер с предзаполненной тестовой базой, обеими машинками и имитацией Telegram WebApp.

---

## Бесплатный деплой на Cloudflare Workers + D1

Приложение укладывается в бесплатный тариф Cloudflare Workers + D1 (cron-триггеры для уведомлений и автоочистки уже прописаны в `wrangler.toml.example`).

1. **Клонируйте репозиторий и установите Wrangler:**
   ```bash
   git clone https://github.com/portretia/washslot.git
   cd washslot
   npm install
   ```

2. **Создайте конфиг Wrangler из шаблона:**
   ```bash
   cp wrangler.toml.example wrangler.toml
   ```

3. **Создайте базу D1 и пропишите её ID:**
   ```bash
   npx wrangler d1 create laundry-db
   ```
   Скопируйте полученный `database_id` в `wrangler.toml` (поле `database_id` внутри `[[d1_databases]]`).

4. **Примените все 10 миграций к удалённой БД:**
   ```bash
   npm run db:remote
   ```
   *(Команда выполняет `wrangler d1 migrations apply laundry-db --remote --config wrangler.toml` и применяет миграции `0001`–`0010`.)*

5. **Задайте секреты Worker:**
   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   # Опционально — Telegram ID администратора для получения баг-репортов и отчётов по калькулятору:
   npx wrangler secret put ADMIN_TELEGRAM_ID
   ```
   `TELEGRAM_WEBHOOK_SECRET` — любая сгенерированная случайная строка (например, 32+ символа из латиницы, цифр, `-` и `_`).

6. **Задеплойте Worker:**
   ```bash
   npm run deploy
   ```

7. **Подключите webhook Telegram-бота** (подставьте свой токен, URL воркера и секрет):
   ```bash
   curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
     -H "Content-Type: application/json" \
     -d '{
       "url": "https://<ваш-домен>/webhook",
       "secret_token": "<TELEGRAM_WEBHOOK_SECRET>"
     }'
   ```

8. **Настройте Mini App в `@BotFather`:**
   - откройте `@BotFather` → `/mybots` → выберите бота → **Bot Settings → Menu Button → Configure menu button** и укажите `https://<ваш-домен>/` (либо создайте Web App через `/newapp`).

> [!WARNING]
> **⚠️ Важно для РФ (доступность `workers.dev`):**
> Стандартные домены `*.workers.dev` могут блокироваться или замедляться российскими провайдерами, из-за чего Mini App внутри Telegram WebView не открывается без VPN. Для стабильной работы в общежитии рекомендуется привязать к Worker **собственный домен** (Custom Domain / Workers Route в панели Cloudflare) или при необходимости развернуть приложение на альтернативном хостинге.

---

## 🔒 Безопасность

- **Проверка подлинности Telegram:** каждый API-запрос в продакшене требует валидной криптографической подписи `initData` по HMAC-SHA-256 (`src/telegram.js`) с контролем срока жизни `auth_date` (до 24 часов). Запросы без подписи — включая `initData === 'demo'` — по умолчанию отклоняются с `401 Unauthorized`.
- **Защита webhook:** входящие обновления на `POST /webhook` отклоняются с `401 Unauthorized`, если заголовок `X-Telegram-Bot-Api-Secret-Token` не совпадает с `TELEGRAM_WEBHOOK_SECRET`.
- **Опциональный read-only предпросмотр (`ALLOW_DEMO_READ`):** в `src/worker.js` (строки 81–84) предусмотрен опциональный read-only режим без Telegram (`Authorization: tma demo`, только `GET`-запросы; любые изменения возвращают `403`). По умолчанию он **отключён** и активируется, только если явно задать переменную окружения `ALLOW_DEMO_READ=1` (например, локально в `.dev.vars` при запуске `wrangler dev`). Локальный сервер `npm run demo` (`demo.js`) подписывает настоящий HMAC `initData` для in-memory SQLite, поэтому для него `ALLOW_DEMO_READ` не требуется.

---

## Как настроить под своё общежитие

| Что настроить | Файл | Описание |
|---|---|---|
| Этажи, комнаты, часовой пояс, лимиты, тихие и ночные часы | `src/config.js` | `ROOM_FLOORS` (`[1..5]`), `ROOM_FIRST` / `ROOM_LAST` (`1..21`, т.е. комнаты `101–521`), `TIMEZONE` (`Europe/Moscow`), `SLOT_MINUTES` (`30`), `MAX_SLOTS` (`8`), `DAYS_AHEAD` (`14`), `TAX_FREE_START_HOUR` / `TAX_FREE_END_HOUR` (`0`–`4`), `QUIET_HOURS_START` / `QUIET_HOURS_END` (`23`–`8`), параметры горящих слотов и подписок. |
| Список стиральных машин | `migrations/0007_two_machines.sql` (таблица `machines`) | Задайте свои названия и количество машин (`id`, `name`, `active`). Можно отредактировать миграцию до первого деплоя или обновить таблицу `machines` в D1 позже. |
| Справочник программ и калькулятор стирки | `src/machineGuides.js` и `src/washingPrograms.json` | Замените программы, лимиты загрузки/отжима и таблицу длительностей под модели машинок в вашем общежитии (ключ в `MACHINE_GUIDES` соответствует `machines.id`). |
| Служебный день | `src/time.js` | Функции `isServiceDate` и текст `SERVICE_DAY_ERROR` (сейчас закрыто 1-е число каждого месяца). Измените условие или верните `false`, если служебный день не нужен. |

---

## Структура проекта

```text
washslot/
├── docs/
│   └── screenshots/
│       ├── 01-schedule.png
│       ├── 02-selection.png
│       ├── 03-bookings.png
│       ├── 04-calculator.png
│       └── 05-finder.png
├── migrations/
│   ├── 0001_init.sql                              # Базовые таблицы: users, machines, bookings, booking_slots
│   ├── 0002_reliability.sql                       # Ревизии записей и защита от гонок (booking_revision_claims)
│   ├── 0003_features.sql                          # Настройки уведомлений, история контактов, горящие слоты
│   ├── 0004_patch_note.sql                        # Флаг показа заметок об обновлении
│   ├── 0005_smart_watch.sql                       # Умные подписки на свободные окна и офферы
│   ├── 0006_bug_reports.sql                       # Таблица баг-репортов пользователей
│   ├── 0007_two_machines.sql                      # Конфигурация 2 машинок (3 этаж и 5 этаж)
│   ├── 0008_default_machine.sql                   # Предпочтительная машинка пользователя по умолчанию
│   ├── 0009_watch_any_machine.sql                 # Подписка на свободное окно «на любой машинке»
│   └── 0010_hot_slot_machine_and_time_reports.sql # Фильтр машинки для горящих слотов и отчёты калькулятора
├── public/
│   ├── index.html                                 # Разметка Telegram Mini App
│   ├── app.js                                     # Фронтенд-логика (без фреймворков и сборщиков)
│   └── styles.css                                 # Стили с поддержкой темы Telegram
├── src/
│   ├── worker.js                                  # HTTP API, webhook Telegram-бота и cron-задачи
│   ├── config.js                                  # Конфигурация комнат, часового пояса, лимитов и таймингов
│   ├── time.js                                    # Работа со слотами, таймзоной, квотами и служебным днём
│   ├── telegram.js                                # HMAC-SHA-256 валидация Telegram initData
│   ├── invariants.js                              # Серверные инварианты и защита транзакций D1
│   ├── notifications.js                           # Поиск окон, умные подписки, горящие слоты и рассылки
│   ├── machineGuides.js                           # Каталоги программ стирки по id машинки
│   ├── calculatorEngine.js                        # Движок расчёта времени стирки (Gorenje G200 SimpliCare)
│   ├── washingPrograms.json                       # Данные программ и модификаторов калькулятора
│   └── tests/
│       └── booking.test.js                        # Автотесты на встроенном node:test
├── demo.js                                        # Локальный демо-сервер на node:sqlite (без внешних зависимостей)
├── package.json                                   # Скрипты запуска, тестов, миграций и отчётов
├── wrangler.toml.example                          # Шаблон конфигурации Cloudflare Workers + D1 + Cron
├── .gitignore
├── LICENSE                                        # Лицензия MIT
└── README.md
```

---

## Авторы

- **portretia** ([@portretia](https://github.com/portretia)) — автор и мейнтейнер проекта (инициатива в общежитии, архитектура, постановка задач, тестирование и внедрение в продакшен).
- **AI-помощники разработки:**
  - **Gemini (Google / Antigravity)**
  - **Claude (Anthropic)**
  - **ChatGPT / Codex (OpenAI)**

Распространяется под лицензией **MIT** — подробности в файле [LICENSE](LICENSE).
