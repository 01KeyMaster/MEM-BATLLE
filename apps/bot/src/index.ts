// Бот @mem_fight_bot: /start и кнопка открытия Mini App.
// Админка (фото → карты) — в admin.ts. Платежи и рефералки — этапы 7–8.
import { Bot, InlineKeyboard } from 'grammy';
import { createPrisma } from '@meme/db';
import { ADMIN_TELEGRAM_ID, BOT_TOKEN, BOT_USERNAME, MINI_APP_SHORT_NAME, UPLOADS_DIR, currentWebAppUrl } from './config.ts';
import { adminComposer } from './admin.ts';

// Разрешаем в параметре только безопасные символы (как требует Telegram)
const cleanParam = (raw: string) => (/^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : undefined);

// Кнопка «Играть» / «Войти в комнату» под сообщением бота.
// Главный способ — web_app-кнопка с текущим адресом игры из .env: она открывает игру сразу,
// даже если в BotFather адрес устарел. Комнату передаём в адресе (?room=КОД).
const playButton = (param?: string) => {
  const url = currentWebAppUrl();
  if (url.startsWith('https://')) {
    const target = new URL(url);
    if (param) target.searchParams.set('room', param);
    return new InlineKeyboard().webApp(param ? '🎮 Войти в комнату' : '🎮 Играть', target.toString());
  }
  // Адреса нет (бот запущен без туннеля) — пробуем Mini App из BotFather
  if (MINI_APP_SHORT_NAME) {
    const base = `https://t.me/${BOT_USERNAME}/${MINI_APP_SHORT_NAME}`;
    return new InlineKeyboard().url('🎮 Играть', param ? `${base}?startapp=${param}` : base);
  }
  return undefined;
};

const bot = new Bot(BOT_TOKEN);

// /start или /start <параметр> — например, ссылка-приглашение в комнату
bot.command('start', async (ctx) => {
  const param = cleanParam(ctx.match);
  const keyboard = playButton(param);

  // Пришёл по приглашению в комнату — говорим прямо, куда нажать
  if (param && !param.startsWith('ref_') && keyboard) {
    await ctx.reply(
      '🃏 Тебя позвали в комнату «Мем-батла»!\n\n' +
        '👇 Нажми кнопку «🎮 Войти в комнату» прямо под этим сообщением',
      { reply_markup: keyboard },
    );
    return;
  }

  await ctx.reply(
    'Привет! Это «Мем-батл» 🃏\n\n' +
      'Собирай колоду мемов, зови друзей и выясняйте, чей мем смешнее.' +
      (keyboard ? '' : '\n\n⚙️ Игра пока не доступна: запусти pnpm dev:tg'),
    { reply_markup: keyboard },
  );
});

// Админка: фото → карты, текст → ситуации (только для ADMIN_TELEGRAM_ID)
const prisma = createPrisma();
bot.use(adminComposer({ prisma, botToken: BOT_TOKEN, adminId: ADMIN_TELEGRAM_ID, uploadsDir: UPLOADS_DIR }));

bot.catch((err) => {
  // Пишем только описание ошибки — без содержимого апдейта
  console.error('Ошибка бота:', err.error instanceof Error ? err.error.message : err.error);
});

const stop = () => {
  void bot.stop();
  void prisma.$disconnect();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

// Меню команд админа видно только ему (у остальных — только /start)
if (ADMIN_TELEGRAM_ID !== null) {
  await bot.api
    .setMyCommands(
      [
        { command: 'admin', description: 'Как добавлять карты' },
        { command: 'packs', description: 'Список паков' },
        { command: 'newpack', description: 'Новый пак: /newpack 50 Название' },
        { command: 'cancel', description: 'Отменить ввод' },
        { command: 'start', description: 'Начать игру' },
      ],
      { scope: { type: 'chat', chat_id: Number(ADMIN_TELEGRAM_ID) } },
    )
    .catch(() => console.warn('⚠️  Не удалось задать меню админа — сначала напиши боту /start'));
}

// Локально — long polling (туннель для бота не нужен)
console.log(`🤖 Бот @${BOT_USERNAME} запущен`);
await bot.start({ drop_pending_updates: true });
