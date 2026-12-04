# Мем-батл

Telegram Mini App — карточная игра с мемами.

## Структура

- `apps/api` — сервер (Fastify): проверка initData, REST API, позже WebSocket
- `apps/web` — Mini App (React + Vite + Tailwind)
- `apps/bot` — бот @mem_fight_bot (grammY)
- `packages/db` — Prisma-схема, миграции, seed
- `packages/shared` — общие типы, Zod-схемы и константы
- `docker/` — Docker Compose

## Запуск одной командой

```bash
pnpm start
```

Сама обновит код с GitHub, запустит Docker и базу, применит миграции, загрузит карты,
запустит API + Mini App + бота и туннель для телефона. Остановить — Ctrl+C.

## Первый запуск вручную (Mac)

1. Установить pnpm: `npm install -g pnpm`
2. Создать `.env`: `cp .env.example .env` и заполнить `BOT_TOKEN`, `MINI_APP_SHORT_NAME`, `ADMIN_TELEGRAM_ID`
3. Установить зависимости: `pnpm install`
4. Запустить Docker Desktop, затем базу: `pnpm db:up`
5. Применить миграции: `pnpm db:migrate`
6. Заполнить базу: `pnpm db:seed`
7. Запустить всё сразу (API + Mini App + бот): `pnpm dev`

Открыть в Safari: http://localhost:5173 (вход без Telegram работает, пока `DEV_AUTH=true`).

## Команды

| Команда | Что делает |
|---|---|
| `pnpm dev` | API, фронтенд и бот вместе |
| `pnpm dev:api` / `dev:web` / `dev:bot` | по отдельности |
| `pnpm test` | тесты |
| `pnpm typecheck` | проверка типов во всём проекте |
| `pnpm db:studio` | просмотр базы в браузере |
| `pnpm content:import` | загрузить паки из папки `content/packs` (или `pnpm content:import <папка>` — один пак) |

## Проверка в Telegram (на телефоне)

1. Один раз: `brew install cloudflared`
2. В одном терминале: `pnpm dev`
3. Во втором терминале: `pnpm dev:tg` — сам запустит туннель, запишет адрес в `.env` и настроит бота
4. На телефоне: открыть @mem_fight_bot → кнопка «Играть» слева от поля ввода (или `/start`)

Оба терминала должны оставаться открытыми. `/newapp` в BotFather для разработки не нужен —
он понадобится для ссылок-приглашений `t.me/mem_fight_bot/<app>?startapp=...` (этап 4).

## Добавлять карты прямо из Telegram (админ)

Работает только для `ADMIN_TELEGRAM_ID` из `.env`. В чате с ботом:
- **фото** (или картинка файлом) → карта-мем; подпись к фото = подпись карты;
- **текст** → ситуации, по одной на строку;
- под каждой картой кнопки: в какой пак, редкость, удалить. Пока пак не выбран — это черновик, в игре его нет;
- `/packs` — паки кнопками: название, цена, описание, иконка, вкл/выкл, мемы и ситуации пака, удаление;
- `/newpack Название` или `/newpack 50 Название` — новый пак, `/cancel` — отменить ввод, `/admin` — справка.

## Свои ситуации и мемы (через папку)

Подробно — в [`content/README.md`](content/README.md). Коротко:
- ситуации — `content/packs/base/situations.txt`, одна строка = одна карта;
- картинки — кидай в `content/packs/base/memes/` (любой размер, скрипт сам обрежет под 4:5 и сожмёт);
- перезапусти `pnpm start`.

В git попадает только бесплатный пак `base`. Платные паки (`content/packs/<другое имя>`) остаются только у тебя.

## Проверить игру втроём на одном Mac

Открой в Safari три вкладки — это три разных игрока (работает, пока `DEV_AUTH=true`):

1. `http://localhost:5173/?dev=1` → «Играть с друзьями» → «Позвать друзей» (ссылка скопируется)
2. Возьми из ссылки код комнаты (после `startapp=` или `start=`)
3. `http://localhost:5173/?dev=2&room=КОД` и `http://localhost:5173/?dev=3&room=КОД`
4. В первой вкладке — «Начать игру»

Чтобы партия была короткой, поставь в `.env` `WIN_SCORE=2` и перезапусти.
