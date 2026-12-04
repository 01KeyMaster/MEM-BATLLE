// Админка прямо в чате с ботом (только для ADMIN_TELEGRAM_ID).
//
//   /packs              → паки кнопками: название, цена, описание, иконка, вкл/выкл, карты, удаление
//   📷 Фото             → карта-мем (подпись к фото = подпись карты), дальше кнопками выбираешь пак
//   ✍️ Текст            → ситуации, по одной на строку
//   /newpack [цена] Название, /cancel, /admin
//
// Новая карта — черновик: в игре её нет, пока не выберешь пак.
import { randomBytes } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Composer, InlineKeyboard, InputFile, type Context } from 'grammy';
import { GAME } from '@meme/shared';
import { makeCardImage, makeIconImage, makePreview, type PrismaClient, type Rarity } from '@meme/db';

type Options = {
  prisma: PrismaClient;
  botToken: string;
  adminId: bigint | null;
  uploadsDir: string;
};

// Что бот ждёт от админа следующим сообщением
type Pending =
  | { kind: 'title' | 'price' | 'description' | 'icon'; packId: string }
  | { kind: 'new-title' }
  | { kind: 'new-price'; title: string };

const DRAFTS_SLUG = '_drafts';
const MAX_FILE_BYTES = 20 * 1024 * 1024; // больше бот скачать не может
const MAX_SITUATION = 200;
const MAX_TITLE = 60;
const MAX_DESCRIPTION = 200;
const MAX_PRICE = 10_000; // ограничение Telegram Stars
const PAGE = 10;

const RARITY: Record<'C' | 'R' | 'L', { value: Rarity; label: string }> = {
  C: { value: 'COMMON', label: 'обычная' },
  R: { value: 'RARE', label: '💙 редкая' },
  L: { value: 'LEGENDARY', label: '💛 легендарная' },
};

const shortId = (bytes: number) => randomBytes(bytes).toString('hex');
const price = (stars: number) => (stars ? `${stars} ⭐` : 'бесплатно');
// Карты из папки content (id «пак--…») не стираем насовсем — иначе папка вернёт их при запуске
const fromFolder = (cardId: string) => cardId.includes('--');

export const adminComposer = ({ prisma, botToken, adminId, uploadsDir }: Options) => {
  const composer = new Composer<Context>();
  // Всё ниже — только для админа. Остальным бот на фото и текст не отвечает.
  const admin = composer.filter(
    (ctx) => adminId !== null && ctx.from?.id !== undefined && BigInt(ctx.from.id) === adminId,
  );

  const pending = new Map<number, Pending>(); // chatId → чего ждём
  const wait = (ctx: Context, p: Pending) => pending.set(ctx.chat!.id, p);
  const cancelKb = new InlineKeyboard().text('✖️ Отмена', 'cancel');

  // ── Общие помощники ───────────────────────────────────────

  // Скрытый пак-«черновик»: сюда попадают новые карты, пока не выбран пак
  const draftsPack = () =>
    prisma.pack.upsert({
      where: { slug: DRAFTS_SLUG },
      update: {},
      create: { slug: DRAFTS_SLUG, title: 'Черновики', isActive: false, sortOrder: 9999 },
    });

  const targetPacks = () =>
    prisma.pack.findMany({ where: { slug: { not: DRAFTS_SLUG } }, orderBy: { sortOrder: 'asc' } });

  // Кнопки выбора пака (по две в ряд)
  const packButtons = (
    kb: InlineKeyboard,
    packs: { id: string; title: string; isActive: boolean }[],
    current: string | null,
    prefix: string,
  ) => {
    packs.forEach((p, i) => {
      kb.text(`${p.id === current ? '✅ ' : ''}${p.title}${p.isActive ? '' : ' (выкл)'}`, `${prefix}:${p.id}`);
      if (i % 2 === 1) kb.row();
    });
    if (packs.length % 2 === 1) kb.row();
    return kb;
  };

  // Предупреждение, если в базовом паке мало мемов для колоды
  const baseWarning = async () => {
    const count = await prisma.card.count({ where: { type: 'MEME', isActive: true, pack: { isBase: true } } });
    return count < GAME.DECK_SIZE ? `\n\n⚠️ В базовом паке ${count} мемов, а для колоды нужно ${GAME.DECK_SIZE}.` : '';
  };

  const filePath = (url: string) => path.join(uploadsDir, url.replace(/^\/uploads\//, ''));

  // Скачивает файл из Telegram. В адресе есть токен — никуда его не пишем.
  const download = async (ctx: Context, fileId: string) => {
    const file = await ctx.api.getFile(fileId);
    if (!file.file_path) throw new Error('Telegram не отдал файл');
    if (file.file_size && file.file_size > MAX_FILE_BYTES) throw new Error('файл больше 20 МБ');
    const res = await fetch(`https://api.telegram.org/file/bot${botToken}/${file.file_path}`);
    if (!res.ok) throw new Error(`не удалось скачать файл (HTTP ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  };

  // id картинки из сообщения (фото или картинка файлом)
  const imageFileId = (ctx: Context) => {
    const msg = ctx.message;
    if (msg?.photo) return msg.photo.at(-1)!.file_id; // самое большое разрешение
    if (msg?.document?.mime_type?.startsWith('image/')) return msg.document.file_id;
    return null;
  };

  // Удаляет карту; если она уже была в играх/колодах или пришла из папки — просто выключает
  const removeCard = async (cardId: string) => {
    const card = await prisma.card.findUnique({ where: { id: cardId } });
    if (!card) return;
    if (!fromFolder(cardId)) {
      try {
        await prisma.card.delete({ where: { id: cardId } });
        if (card.imageUrl?.startsWith('/uploads/cards/tg/')) await unlink(filePath(card.imageUrl)).catch(() => {});
        return;
      } catch {
        // есть в истории игр — ниже выключим
      }
    }
    await prisma.card.update({ where: { id: cardId }, data: { isActive: false } });
  };

  // ── Экран пака ────────────────────────────────────────────

  const packView = async (packId: string) => {
    const pack = await prisma.pack.findUnique({
      where: { id: packId },
      include: { _count: { select: { owners: true } } },
    });
    if (!pack) return null;
    const [memes, situations] = await Promise.all([
      prisma.card.count({ where: { packId, type: 'MEME', isActive: true } }),
      prisma.card.count({ where: { packId, type: 'SITUATION', isActive: true } }),
    ]);
    const text =
      `📦 ${pack.title}\n\n` +
      `Цена: ${price(pack.priceStars)}${pack.priceStars ? '' : ' — есть у всех игроков'}\n` +
      `Статус: ${pack.isActive ? '🟢 включён' : '⚪️ выключен — в игре и магазине его нет'}\n` +
      (pack.isBase ? 'Базовый пак: из него собирается колода у новичков и ботов\n' : '') +
      `Мемов: ${memes} · ситуаций: ${situations}\n` +
      (pack._count.owners ? `Купили: ${pack._count.owners}\n` : '') +
      `Иконка: ${pack.iconUrl ? 'есть' : 'нет'}\n` +
      `Описание: ${pack.description || '—'}`;

    const kb = new InlineKeyboard()
      .text('✏️ Название', `pe:${pack.id}:t`)
      .text('⭐ Цена', `pe:${pack.id}:p`)
      .row()
      .text('📝 Описание', `pe:${pack.id}:d`)
      .text('🖼 Иконка', `pe:${pack.id}:i`)
      .row()
      .text(`🃏 Мемы (${memes})`, `pc:${pack.id}:0`)
      .text(`💬 Ситуации (${situations})`, `ps:${pack.id}:0`)
      .row();
    if (!pack.isBase) {
      kb.text(pack.isActive ? '⚪️ Выключить' : '🟢 Включить', `pt:${pack.id}`)
        .text('🗑 Удалить пак', `pd:${pack.id}`)
        .row();
    }
    kb.text('← Все паки', 'pl');
    return { text, kb };
  };

  const packsList = async () => {
    const packs = await targetPacks();
    const drafts = await prisma.card.count({ where: { pack: { slug: DRAFTS_SLUG }, isActive: false } });
    const kb = new InlineKeyboard();
    for (const p of packs) {
      kb.text(`${p.isActive ? '🟢' : '⚪️'} ${p.title} · ${price(p.priceStars)}`, `pk:${p.id}`).row();
    }
    kb.text('➕ Новый пак', 'pn').row();
    if (drafts) kb.text(`📥 Черновики (${drafts})`, 'dr:0').row();
    return { text: '📦 Паки. Нажми на пак, чтобы его изменить:', kb };
  };

  // Показать экран: отредактировать текущее сообщение (по кнопке) или прислать новое
  const show = async (ctx: Context, view: { text: string; kb: InlineKeyboard } | null) => {
    if (!view) return ctx.reply('Пак не найден — возможно, его уже удалили.');
    if (ctx.callbackQuery?.message?.text) {
      return ctx.editMessageText(view.text, { reply_markup: view.kb }).catch(() => {});
    }
    return ctx.reply(view.text, { reply_markup: view.kb });
  };

  // ── Экран карты-мема ──────────────────────────────────────

  const memeView = async (cardId: string) => {
    const card = await prisma.card.findUnique({ where: { id: cardId }, include: { pack: true } });
    if (!card) return null;
    const packs = await targetPacks();
    const inGame = card.isActive && card.pack.slug !== DRAFTS_SLUG;
    const rarity = Object.values(RARITY).find((r) => r.value === card.rarity)!.label;
    const caption =
      (inGame ? `✅ В игре · пак «${card.pack.title}»` : '📥 Черновик — выбери пак, и карта появится в игре') +
      `\nРедкость: ${rarity}` +
      (card.text ? `\nПодпись: ${card.text}` : '') +
      (inGame ? await baseWarning() : '');

    const kb = packButtons(new InlineKeyboard(), packs, inGame ? card.packId : null, `mv:${card.id}`);
    for (const [key, r] of Object.entries(RARITY)) {
      kb.text(r.value === card.rarity ? `• ${r.label} •` : r.label, `rr:${card.id}:${key}`);
    }
    kb.row().text('🗑 Удалить', `del:${card.id}`);
    return { caption, kb };
  };

  // Присылает карты-мемы страницей по PAGE штук
  const sendMemes = async (ctx: Context, where: object, offset: number, more: (next: number) => string, back?: string) => {
    const [cards, total] = await Promise.all([
      prisma.card.findMany({ where, orderBy: { createdAt: 'asc' }, skip: offset, take: PAGE }),
      prisma.card.count({ where }),
    ]);
    if (!total) return ctx.reply('Здесь пока нет мемов.');
    for (const card of cards) {
      const view = await memeView(card.id);
      if (!view || !card.imageUrl) continue;
      try {
        const preview = await makePreview(filePath(card.imageUrl));
        await ctx.replyWithPhoto(new InputFile(preview, 'card.jpg'), { caption: view.caption, reply_markup: view.kb });
      } catch {
        await ctx.reply(`(картинка не найдена)\n${view.caption}`, { reply_markup: view.kb });
      }
    }
    const shown = offset + cards.length;
    const kb = new InlineKeyboard();
    if (shown < total) kb.text('Ещё →', more(shown));
    if (back) kb.text('← К паку', back);
    await ctx.reply(`Показано ${offset + 1}–${shown} из ${total}`, { reply_markup: kb });
  };

  // ── Список ситуаций пака ──────────────────────────────────

  const situationsView = async (packId: string, offset: number) => {
    const where = { packId, type: 'SITUATION' as const, isActive: true };
    const [items, total, pack] = await Promise.all([
      prisma.card.findMany({ where, orderBy: { createdAt: 'asc' }, skip: offset, take: PAGE }),
      prisma.card.count({ where }),
      prisma.pack.findUnique({ where: { id: packId } }),
    ]);
    if (!pack) return null;
    if (!total) {
      return {
        text: `💬 В паке «${pack.title}» пока нет ситуаций.\nПришли мне текст — каждая строка станет ситуацией.`,
        kb: new InlineKeyboard().text('← К паку', `pk:${packId}`),
      };
    }
    const lines = items.map((c, i) => `${offset + i + 1}. ${c.text}`);
    const kb = new InlineKeyboard();
    items.forEach((c, i) => {
      kb.text(`🗑 ${offset + i + 1}`, `sd:${c.id}:${offset}`);
      if (i % 5 === 4) kb.row();
    });
    kb.row();
    if (offset > 0) kb.text('← Назад', `ps:${packId}:${Math.max(0, offset - PAGE)}`);
    if (offset + PAGE < total) kb.text('Дальше →', `ps:${packId}:${offset + PAGE}`);
    kb.row().text('← К паку', `pk:${packId}`);
    return {
      text: `💬 Ситуации пака «${pack.title}» (${offset + 1}–${offset + items.length} из ${total}):\n\n${lines.join('\n')}\n\nНажми 🗑 с номером, чтобы удалить.`,
      kb,
    };
  };

  // ── Команды ───────────────────────────────────────────────

  admin.command('admin', (ctx) =>
    ctx.reply(
      '👑 Админка Мем-батла\n\n' +
        '/packs — все паки: название, цена, описание, иконка, карты, вкл/выкл, удаление\n\n' +
        '📷 Пришли фото — сделаю из него карту-мем (подпись к фото станет подписью карты).\n' +
        '✍️ Пришли текст — каждая строка станет ситуацией.\n' +
        'Под картой выбираешь пак, редкость или удаляешь.\n\n' +
        '/newpack Название — новый бесплатный пак\n' +
        '/newpack 50 Название — пак за 50 звёзд\n' +
        '/cancel — отменить ввод',
    ),
  );

  admin.command('cancel', async (ctx) => {
    pending.delete(ctx.chat.id);
    await ctx.reply('Отменил.');
  });

  admin.callbackQuery('cancel', async (ctx) => {
    pending.delete(ctx.chat!.id);
    await ctx.editMessageText('Отменил.').catch(() => {});
    await ctx.answerCallbackQuery();
  });

  admin.command('packs', async (ctx) => show(ctx, await packsList()));
  admin.callbackQuery('pl', async (ctx) => {
    await show(ctx, await packsList());
    await ctx.answerCallbackQuery();
  });

  const createPack = async (title: string, stars: number) => {
    const last = await prisma.pack.findFirst({ where: { slug: { not: DRAFTS_SLUG } }, orderBy: { sortOrder: 'desc' } });
    return prisma.pack.create({
      data: { slug: `tg-${shortId(4)}`, title, priceStars: stars, sortOrder: (last?.sortOrder ?? 0) + 10 },
    });
  };

  admin.command('newpack', async (ctx) => {
    const match = ctx.match.trim().match(/^(?:(\d{1,5})\s+)?(.+)$/s);
    if (!match) {
      wait(ctx, { kind: 'new-title' });
      return ctx.reply('Как назовём новый пак?', { reply_markup: cancelKb });
    }
    const stars = Number(match[1] ?? 0);
    const title = match[2]!.trim();
    if (title.length > MAX_TITLE) return ctx.reply(`Название длиннее ${MAX_TITLE} символов — сократи.`);
    if (stars > MAX_PRICE) return ctx.reply(`Цена — не больше ${MAX_PRICE} звёзд.`);
    const pack = await createPack(title, stars);
    await ctx.reply('📦 Пак создан! Присылай фото и выбирай этот пак кнопкой.');
    await show(ctx, await packView(pack.id));
  });

  // ── Кнопки паков ──────────────────────────────────────────

  admin.callbackQuery('pn', async (ctx) => {
    wait(ctx, { kind: 'new-title' });
    await ctx.reply('Как назовём новый пак?', { reply_markup: cancelKb });
    await ctx.answerCallbackQuery();
  });

  admin.callbackQuery(/^pk:([\w-]+)$/, async (ctx) => {
    await show(ctx, await packView(ctx.match[1]!));
    await ctx.answerCallbackQuery();
  });

  const ASK: Record<string, { kind: 'title' | 'price' | 'description' | 'icon'; question: string }> = {
    t: { kind: 'title', question: `Пришли новое название (до ${MAX_TITLE} символов)` },
    p: { kind: 'price', question: `Сколько звёзд стоит пак? Пришли число от 0 до ${MAX_PRICE}.\n0 — бесплатно, пак будет у всех игроков.` },
    d: { kind: 'description', question: `Пришли описание пака (до ${MAX_DESCRIPTION} символов) — его видно в магазине.\nЧтобы убрать описание, пришли «-».` },
    i: { kind: 'icon', question: 'Пришли картинку для иконки пака — обрежу в квадрат.' },
  };

  admin.callbackQuery(/^pe:([\w-]+):([tpdi])$/, async (ctx) => {
    const [, packId, field] = ctx.match;
    const ask = ASK[field!]!;
    wait(ctx, { kind: ask.kind, packId: packId! });
    await ctx.reply(ask.question, { reply_markup: cancelKb });
    await ctx.answerCallbackQuery();
  });

  admin.callbackQuery(/^pt:([\w-]+)$/, async (ctx) => {
    const pack = await prisma.pack.findUnique({ where: { id: ctx.match[1] } });
    if (!pack || pack.isBase) return ctx.answerCallbackQuery({ text: 'Базовый пак выключить нельзя' });
    await prisma.pack.update({ where: { id: pack.id }, data: { isActive: !pack.isActive } });
    await show(ctx, await packView(pack.id));
    await ctx.answerCallbackQuery({ text: pack.isActive ? 'Пак выключен' : 'Пак включён' });
  });

  // Удаление пака — с подтверждением
  admin.callbackQuery(/^pd:([\w-]+)$/, async (ctx) => {
    const pack = await prisma.pack.findUnique({
      where: { id: ctx.match[1] },
      include: { _count: { select: { owners: true, cards: true } } },
    });
    if (!pack || pack.isBase) return ctx.answerCallbackQuery({ text: 'Базовый пак удалить нельзя' });
    if (pack._count.owners) {
      return show(ctx, {
        text: `Пак «${pack.title}» уже купили ${pack._count.owners} чел. — удалить его нельзя, иначе они потеряют покупку.\nМожно выключить: в игре и магазине его не будет.`,
        kb: new InlineKeyboard().text('⚪️ Выключить', `pt:${pack.id}`).text('← Назад', `pk:${pack.id}`),
      });
    }
    await show(ctx, {
      text: `Точно удалить пак «${pack.title}» и все его карты (${pack._count.cards})?\nЭто нельзя отменить.`,
      kb: new InlineKeyboard().text('🗑 Да, удалить', `pdd:${pack.id}`).text('Нет', `pk:${pack.id}`),
    });
    await ctx.answerCallbackQuery();
  });

  admin.callbackQuery(/^pdd:([\w-]+)$/, async (ctx) => {
    const pack = await prisma.pack.findUnique({ where: { id: ctx.match[1] }, include: { cards: true } });
    if (!pack || pack.isBase) return ctx.answerCallbackQuery({ text: 'Нельзя' });
    const drafts = await draftsPack();
    for (const card of pack.cards) {
      await removeCard(card.id);
      // Выжившие (были в играх) прячем в черновики, чтобы пак можно было удалить
      await prisma.card.updateMany({ where: { id: card.id }, data: { packId: drafts.id, isActive: false } });
    }
    try {
      await prisma.pack.delete({ where: { id: pack.id } });
      await show(ctx, { text: `🗑 Пак «${pack.title}» удалён.`, kb: new InlineKeyboard().text('← Все паки', 'pl') });
    } catch {
      await prisma.pack.update({ where: { id: pack.id }, data: { isActive: false } });
      await show(ctx, {
        text: `Пак «${pack.title}» уже участвовал в покупках, поэтому я его выключил, а не удалил.`,
        kb: new InlineKeyboard().text('← Все паки', 'pl'),
      });
    }
    await ctx.answerCallbackQuery();
  });

  // Карты пака и черновики
  admin.callbackQuery(/^pc:([\w-]+):(\d+)$/, async (ctx) => {
    const [, packId, offset] = ctx.match;
    await ctx.answerCallbackQuery();
    await sendMemes(ctx, { packId, type: 'MEME', isActive: true }, Number(offset), (n) => `pc:${packId}:${n}`, `pk:${packId}`);
  });

  admin.callbackQuery(/^dr:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await sendMemes(ctx, { pack: { slug: DRAFTS_SLUG }, type: 'MEME', isActive: false }, Number(ctx.match[1]), (n) => `dr:${n}`);
  });

  admin.callbackQuery(/^ps:([\w-]+):(\d+)$/, async (ctx) => {
    await show(ctx, await situationsView(ctx.match[1]!, Number(ctx.match[2])));
    await ctx.answerCallbackQuery();
  });

  admin.callbackQuery(/^sd:([\w-]+):(\d+)$/, async (ctx) => {
    const [, cardId, offset] = ctx.match;
    const card = await prisma.card.findUnique({ where: { id: cardId } });
    if (card) await removeCard(card.id);
    if (card) await show(ctx, await situationsView(card.packId, Number(offset)));
    await ctx.answerCallbackQuery({ text: 'Удалено' });
  });

  // ── Кнопки под картой-мемом ───────────────────────────────

  const refreshMeme = async (ctx: Context, cardId: string) => {
    const view = await memeView(cardId);
    if (view) await ctx.editMessageCaption({ caption: view.caption, reply_markup: view.kb }).catch(() => {});
  };

  admin.callbackQuery(/^mv:([\w-]+):([\w-]+)$/, async (ctx) => {
    const [, cardId, packId] = ctx.match;
    const pack = await prisma.pack.findUnique({ where: { id: packId } });
    if (!pack) return ctx.answerCallbackQuery({ text: 'Пак не найден' });
    await prisma.card.update({ where: { id: cardId }, data: { packId, isActive: true } });
    await refreshMeme(ctx, cardId!);
    await ctx.answerCallbackQuery({ text: `Карта в паке «${pack.title}»` });
  });

  admin.callbackQuery(/^rr:([\w-]+):([CRL])$/, async (ctx) => {
    const [, cardId, key] = ctx.match;
    await prisma.card.update({ where: { id: cardId }, data: { rarity: RARITY[key as 'C' | 'R' | 'L'].value } });
    await refreshMeme(ctx, cardId!);
    await ctx.answerCallbackQuery();
  });

  admin.callbackQuery(/^del:([\w-]+)$/, async (ctx) => {
    await removeCard(ctx.match[1]!);
    await ctx.editMessageCaption({ caption: `🗑 Карта удалена${await baseWarning()}` }).catch(() => {});
    await ctx.answerCallbackQuery({ text: 'Удалено' });
  });

  // ── Ответы на вопросы бота (название, цена, описание) ─────

  const handleTextInput = async (ctx: Context, p: Pending, text: string) => {
    const chatId = ctx.chat!.id;
    switch (p.kind) {
      case 'new-title':
      case 'title': {
        if (text.length > MAX_TITLE) return ctx.reply(`Длиннее ${MAX_TITLE} символов — сократи и пришли снова.`);
        if (p.kind === 'new-title') {
          wait(ctx, { kind: 'new-price', title: text });
          return ctx.reply(`Сколько звёзд стоит «${text}»? Пришли число от 0 до ${MAX_PRICE}.\n0 — бесплатно, пак будет у всех.`, { reply_markup: cancelKb });
        }
        await prisma.pack.update({ where: { id: p.packId }, data: { title: text } });
        break;
      }
      case 'new-price':
      case 'price': {
        if (!/^\d{1,5}$/.test(text) || Number(text) > MAX_PRICE) {
          return ctx.reply(`Нужно целое число от 0 до ${MAX_PRICE}. Пришли ещё раз.`, { reply_markup: cancelKb });
        }
        if (p.kind === 'new-price') {
          pending.delete(chatId);
          const pack = await createPack(p.title, Number(text));
          await ctx.reply('📦 Пак создан! Присылай фото и выбирай этот пак кнопкой.');
          return show(ctx, await packView(pack.id));
        }
        await prisma.pack.update({ where: { id: p.packId }, data: { priceStars: Number(text) } });
        break;
      }
      case 'description': {
        if (text.length > MAX_DESCRIPTION) return ctx.reply(`Длиннее ${MAX_DESCRIPTION} символов — сократи.`);
        await prisma.pack.update({ where: { id: p.packId }, data: { description: text === '-' ? '' : text } });
        break;
      }
      case 'icon':
        return ctx.reply('Жду картинку для иконки 🖼 (или /cancel)');
    }
    pending.delete(chatId);
    await ctx.reply('✅ Сохранил');
    await show(ctx, await packView(p.packId));
  };

  // ── Текст: ответ на вопрос или новые ситуации ─────────────

  admin.on('message:text', async (ctx, next) => {
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return next(); // команды обрабатываются выше
    const p = pending.get(ctx.chat.id);
    if (p) return handleTextInput(ctx, p, text);

    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    const tooLong = lines.find((l) => l.length > MAX_SITUATION);
    if (tooLong) {
      return ctx.reply(`❌ Ситуация длиннее ${MAX_SITUATION} символов:\n«${tooLong.slice(0, 60)}…»\nСократи и пришли снова.`);
    }
    if (lines.length > 100) return ctx.reply('❌ За раз — не больше 100 ситуаций.');

    const batch = shortId(4);
    const drafts = await draftsPack();
    await prisma.card.createMany({
      data: lines.map((line, i) => ({
        id: `tgs-${batch}-${i}`,
        packId: drafts.id,
        type: 'SITUATION' as const,
        text: line,
        source: 'текст админа',
        license: 'own',
        isActive: false,
      })),
    });
    const kb = packButtons(new InlineKeyboard(), await targetPacks(), null, `smv:${batch}`).text('🗑 Удалить', `sdel:${batch}`);
    await ctx.reply(
      `✍️ Ситуаций: ${lines.length}\n\n${lines.map((l) => `• ${l}`).join('\n')}\n\n📥 Пока черновик — в какой пак добавить?`,
      { reply_markup: kb },
    );
  });

  admin.callbackQuery(/^smv:([0-9a-f]+):([\w-]+)$/, async (ctx) => {
    const [, batch, packId] = ctx.match;
    const pack = await prisma.pack.findUnique({ where: { id: packId } });
    if (!pack) return ctx.answerCallbackQuery({ text: 'Пак не найден' });
    const { count } = await prisma.card.updateMany({
      where: { id: { startsWith: `tgs-${batch}-` } },
      data: { packId, isActive: true },
    });
    const kb = packButtons(new InlineKeyboard(), await targetPacks(), packId!, `smv:${batch}`).text('🗑 Удалить', `sdel:${batch}`);
    const body = ctx.callbackQuery.message?.text?.split('\n\n📥')[0]?.split('\n\n✅')[0] ?? '';
    await ctx.editMessageText(`${body}\n\n✅ В игре · пак «${pack.title}» (${count})`, { reply_markup: kb }).catch(() => {});
    await ctx.answerCallbackQuery({ text: `Добавлено в «${pack.title}»` });
  });

  admin.callbackQuery(/^sdel:([0-9a-f]+)$/, async (ctx) => {
    const cards = await prisma.card.findMany({ where: { id: { startsWith: `tgs-${ctx.match[1]}-` } } });
    for (const c of cards) await removeCard(c.id);
    await ctx.editMessageText('🗑 Ситуации удалены').catch(() => {});
    await ctx.answerCallbackQuery({ text: 'Удалено' });
  });

  // ── Картинка: иконка пака или новая карта-мем ─────────────

  admin.on(['message:photo', 'message:document'], async (ctx) => {
    const fileId = imageFileId(ctx);
    if (!fileId) return ctx.reply('Это не картинка 🤔 Пришли фото или картинку файлом.');
    const p = pending.get(ctx.chat.id);
    const dir = path.join(uploadsDir, 'cards', 'tg');
    await mkdir(dir, { recursive: true });

    // Ждали иконку пака
    if (p?.kind === 'icon') {
      try {
        const icon = await makeIconImage(await download(ctx, fileId));
        const name = `icon-${shortId(6)}.webp`;
        await writeFile(path.join(dir, name), icon);
        const old = await prisma.pack.findUnique({ where: { id: p.packId } });
        await prisma.pack.update({ where: { id: p.packId }, data: { iconUrl: `/uploads/cards/tg/${name}` } });
        if (old?.iconUrl?.startsWith('/uploads/cards/tg/icon-')) await unlink(filePath(old.iconUrl)).catch(() => {});
        pending.delete(ctx.chat.id);
        await ctx.reply('✅ Иконка сохранена');
        await show(ctx, await packView(p.packId));
      } catch (e) {
        await ctx.reply(`❌ Не получилось: ${e instanceof Error ? e.message : 'неизвестная ошибка'}`);
      }
      return;
    }
    if (p) pending.delete(ctx.chat.id); // ждали текст, а пришло фото — считаем, что передумал

    const waitMsg = await ctx.reply('⏳ Делаю карту…');
    try {
      const image = await makeCardImage(await download(ctx, fileId));
      const id = `tg-${shortId(6)}`;
      await writeFile(path.join(dir, `${id}.webp`), image);
      const drafts = await draftsPack();
      await prisma.card.create({
        data: {
          id,
          packId: drafts.id,
          type: 'MEME',
          imageUrl: `/uploads/cards/tg/${id}.webp`,
          text: ctx.message.caption?.trim().slice(0, 100) || null,
          source: 'загружено админом через бота',
          license: 'admin-upload',
          isActive: false,
        },
      });
      const view = (await memeView(id))!;
      await ctx.replyWithPhoto(new InputFile(await makePreview(image), 'card.jpg'), {
        caption: view.caption,
        reply_markup: view.kb,
      });
    } catch (e) {
      await ctx.reply(`❌ Не получилось: ${e instanceof Error ? e.message : 'неизвестная ошибка'}`);
    } finally {
      await ctx.api.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {});
    }
  });

  return composer;
};
