// Админка прямо в чате с ботом (только для ADMIN_TELEGRAM_ID).
//
//   📷 Фото (или картинка файлом)  → карта-мем. Подпись к фото = подпись карты.
//   ✍️ Текст                       → ситуации, по одной на строку.
//   /newpack Название              → новый бесплатный пак
//   /newpack 50 Название           → пак за 50 звёзд
//   /packs                         → список паков
//
// Новая карта — черновик: в игре её нет, пока не выберешь пак кнопкой.
import { randomBytes } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Composer, InlineKeyboard, InputFile, type Context } from 'grammy';
import { GAME } from '@meme/shared';
import { makeCardImage, type PrismaClient, type Rarity } from '@meme/db';

type Options = {
  prisma: PrismaClient;
  botToken: string;
  adminId: bigint | null;
  uploadsDir: string;
};

const DRAFTS_SLUG = '_drafts';
const MAX_FILE_BYTES = 20 * 1024 * 1024; // больше бот скачать не может
const MAX_SITUATION = 200;

const RARITY: Record<'C' | 'R' | 'L', { value: Rarity; label: string }> = {
  C: { value: 'COMMON', label: 'обычная' },
  R: { value: 'RARE', label: '💙 редкая' },
  L: { value: 'LEGENDARY', label: '💛 легендарная' },
};

const shortId = (bytes: number) => randomBytes(bytes).toString('hex');

export const adminComposer = ({ prisma, botToken, adminId, uploadsDir }: Options) => {
  const composer = new Composer<Context>();
  // Всё ниже работает только для админа. Остальным бот просто не отвечает на фото и текст.
  const admin = composer.filter((ctx) => adminId !== null && ctx.from?.id !== undefined && BigInt(ctx.from.id) === adminId);

  // ── Помощники ─────────────────────────────────────────────

  // Скрытый пак-«черновик»: сюда попадают новые карты, пока не выбран пак
  const draftsPack = () =>
    prisma.pack.upsert({
      where: { slug: DRAFTS_SLUG },
      update: {},
      create: { slug: DRAFTS_SLUG, title: 'Черновики', isActive: false, sortOrder: 9999 },
    });

  // Паки, в которые можно положить карту (без черновиков)
  const targetPacks = () =>
    prisma.pack.findMany({ where: { slug: { not: DRAFTS_SLUG } }, orderBy: { sortOrder: 'asc' } });

  const packKeyboard = (kb: InlineKeyboard, packs: { id: string; title: string; isActive: boolean }[], current: string | null, prefix: string) => {
    packs.forEach((p, i) => {
      const mark = p.id === current ? '✅ ' : '';
      const off = p.isActive ? '' : ' (выкл)';
      kb.text(`${mark}${p.title}${off}`, `${prefix}:${p.id}`);
      if (i % 2 === 1) kb.row();
    });
    if (packs.length % 2 === 1) kb.row();
    return kb;
  };

  // Предупреждение, если базовый пак стал слишком маленьким для колоды
  const baseWarning = async () => {
    const count = await prisma.card.count({ where: { type: 'MEME', isActive: true, pack: { isBase: true } } });
    return count < GAME.DECK_SIZE
      ? `\n\n⚠️ В базовом паке ${count} мемов, а для колоды нужно ${GAME.DECK_SIZE}.`
      : '';
  };

  // Текст и кнопки под картой-мемом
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

    const kb = packKeyboard(new InlineKeyboard(), packs, inGame ? card.packId : null, `mv:${card.id}`);
    for (const [key, r] of Object.entries(RARITY)) {
      kb.text(r.value === card.rarity ? `• ${r.label} •` : r.label, `rr:${card.id}:${key}`);
    }
    kb.row().text('🗑 Удалить', `del:${card.id}`);
    return { caption, kb };
  };

  // Скачивает файл из Telegram. Адрес содержит токен — никуда его не пишем.
  const download = async (ctx: Context, fileId: string) => {
    const file = await ctx.api.getFile(fileId);
    if (!file.file_path) throw new Error('Telegram не отдал файл');
    if (file.file_size && file.file_size > MAX_FILE_BYTES) throw new Error('файл больше 20 МБ');
    const res = await fetch(`https://api.telegram.org/file/bot${botToken}/${file.file_path}`);
    if (!res.ok) throw new Error(`не удалось скачать файл (HTTP ${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  };

  // ── Справка ───────────────────────────────────────────────

  admin.command('admin', (ctx) =>
    ctx.reply(
      '👑 Админка Мем-батла\n\n' +
        '📷 Пришли фото — сделаю из него карту-мем. Подпись к фото станет подписью карты.\n' +
        '✍️ Пришли текст — каждая строка станет ситуацией.\n\n' +
        'Под каждой картой будут кнопки: в какой пак, редкость, удалить.\n\n' +
        '/packs — список паков\n' +
        '/newpack Название — новый бесплатный пак\n' +
        '/newpack 50 Название — пак за 50 звёзд',
    ),
  );

  // ── Паки ──────────────────────────────────────────────────

  admin.command('packs', async (ctx) => {
    const packs = await prisma.pack.findMany({
      orderBy: { sortOrder: 'asc' },
      include: { _count: { select: { cards: { where: { isActive: true, type: 'MEME' } } } } },
    });
    const situations = await prisma.card.groupBy({
      by: ['packId'],
      where: { isActive: true, type: 'SITUATION' },
      _count: true,
    });
    const sitCount = new Map(situations.map((s) => [s.packId, s._count]));
    const drafts = await prisma.card.count({ where: { pack: { slug: DRAFTS_SLUG } } });
    const lines = packs
      .filter((p) => p.slug !== DRAFTS_SLUG)
      .map(
        (p) =>
          `${p.isActive ? '🟢' : '⚪️'} ${p.title} — ${p.priceStars ? `${p.priceStars} ⭐` : 'бесплатно'}` +
          `${p.isBase ? ' (базовый)' : ''}\n     мемов ${p._count.cards}, ситуаций ${sitCount.get(p.id) ?? 0}`,
      );
    await ctx.reply(`📦 Паки:\n\n${lines.join('\n')}` + (drafts ? `\n\n📥 В черновиках: ${drafts}` : ''));
  });

  admin.command('newpack', async (ctx) => {
    const match = ctx.match.trim().match(/^(?:(\d{1,5})\s+)?(.{1,60})$/s);
    if (!match) return ctx.reply('Напиши так: /newpack Название  или  /newpack 50 Название');
    const price = Number(match[1] ?? 0);
    const title = match[2]!.trim();
    await prisma.pack.create({
      data: { slug: `tg-${shortId(4)}`, title, priceStars: price, sortOrder: 50 },
    });
    await ctx.reply(
      `📦 Пак «${title}» создан — ${price ? `${price} ⭐` : 'бесплатный (есть у всех)'}.\n` +
        'Теперь присылай фото и выбирай этот пак кнопкой.' +
        (price ? '\n\nКупить его можно будет, когда заработает магазин.' : ''),
    );
  });

  // ── Фото → карта-мем ──────────────────────────────────────

  admin.on(['message:photo', 'message:document'], async (ctx) => {
    const msg = ctx.message;
    let fileId: string;
    if (msg.photo) {
      fileId = msg.photo.at(-1)!.file_id; // самое большое разрешение
    } else if (msg.document?.mime_type?.startsWith('image/')) {
      fileId = msg.document.file_id;
    } else {
      return ctx.reply('Это не картинка 🤔 Пришли фото или картинку файлом.');
    }

    const wait = await ctx.reply('⏳ Делаю карту…');
    try {
      const image = await makeCardImage(await download(ctx, fileId));
      const id = `tg-${shortId(6)}`;
      const dir = path.join(uploadsDir, 'cards', 'tg');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${id}.webp`), image);

      const drafts = await draftsPack();
      await prisma.card.create({
        data: {
          id,
          packId: drafts.id,
          type: 'MEME',
          imageUrl: `/uploads/cards/tg/${id}.webp`,
          text: msg.caption?.trim().slice(0, 100) || null,
          source: 'загружено админом через бота',
          license: 'admin-upload',
          isActive: false,
        },
      });

      const view = (await memeView(id))!;
      await ctx.replyWithPhoto(new InputFile(image, `${id}.webp`), { caption: view.caption, reply_markup: view.kb });
    } catch (e) {
      await ctx.reply(`❌ Не получилось: ${e instanceof Error ? e.message : 'неизвестная ошибка'}`);
    } finally {
      await ctx.api.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {});
    }
  });

  admin.callbackQuery(/^mv:([\w-]+):([\w-]+)$/, async (ctx) => {
    const [, cardId, packId] = ctx.match;
    const pack = await prisma.pack.findUnique({ where: { id: packId } });
    if (!pack) return ctx.answerCallbackQuery({ text: 'Пак не найден' });
    await prisma.card.update({ where: { id: cardId }, data: { packId, isActive: true } });
    const view = await memeView(cardId!);
    if (view) await ctx.editMessageCaption({ caption: view.caption, reply_markup: view.kb }).catch(() => {});
    await ctx.answerCallbackQuery({ text: `Карта в паке «${pack.title}»` });
  });

  admin.callbackQuery(/^rr:([\w-]+):([CRL])$/, async (ctx) => {
    const [, cardId, key] = ctx.match;
    await prisma.card.update({ where: { id: cardId }, data: { rarity: RARITY[key as 'C' | 'R' | 'L'].value } });
    const view = await memeView(cardId!);
    if (view) await ctx.editMessageCaption({ caption: view.caption, reply_markup: view.kb }).catch(() => {});
    await ctx.answerCallbackQuery();
  });

  admin.callbackQuery(/^del:([\w-]+)$/, async (ctx) => {
    const cardId = ctx.match[1]!;
    const card = await prisma.card.findUnique({ where: { id: cardId } });
    if (!card) return ctx.answerCallbackQuery({ text: 'Уже удалена' });
    try {
      await prisma.card.delete({ where: { id: cardId } });
      if (card.imageUrl?.startsWith('/uploads/cards/tg/')) {
        await unlink(path.join(uploadsDir, card.imageUrl.replace('/uploads/', ''))).catch(() => {});
      }
    } catch {
      // Карта уже была в играх или в чьей-то колоде — не стираем, а прячем в черновики
      const drafts = await draftsPack();
      await prisma.card.update({ where: { id: cardId }, data: { isActive: false, packId: drafts.id } });
    }
    await ctx.editMessageCaption({ caption: `🗑 Карта удалена${await baseWarning()}` }).catch(() => {});
    await ctx.answerCallbackQuery({ text: 'Удалено' });
  });

  // ── Текст → ситуации ──────────────────────────────────────

  admin.on('message:text', async (ctx, next) => {
    if (ctx.message.text.startsWith('/')) return next(); // команды — не ситуации
    const lines = ctx.message.text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const tooLong = lines.filter((l) => l.length > MAX_SITUATION);
    if (tooLong.length) {
      return ctx.reply(`❌ Ситуация длиннее ${MAX_SITUATION} символов:\n«${tooLong[0]!.slice(0, 60)}…»\nСократи и пришли снова.`);
    }
    if (lines.length > 100) return ctx.reply('❌ За раз — не больше 100 ситуаций.');

    const batch = shortId(4);
    const drafts = await draftsPack();
    await prisma.card.createMany({
      data: lines.map((text, i) => ({
        id: `tgs-${batch}-${i}`,
        packId: drafts.id,
        type: 'SITUATION' as const,
        text,
        source: 'текст админа',
        license: 'own',
        isActive: false,
      })),
    });
    const kb = packKeyboard(new InlineKeyboard(), await targetPacks(), null, `smv:${batch}`).text('🗑 Удалить', `sdel:${batch}`);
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
    const kb = packKeyboard(new InlineKeyboard(), await targetPacks(), packId!, `smv:${batch}`).text('🗑 Удалить', `sdel:${batch}`);
    const text = ctx.callbackQuery.message?.text?.split('\n\n📥')[0]?.split('\n\n✅')[0] ?? '';
    await ctx.editMessageText(`${text}\n\n✅ В игре · пак «${pack.title}» (${count})`, { reply_markup: kb }).catch(() => {});
    await ctx.answerCallbackQuery({ text: `Добавлено в «${pack.title}»` });
  });

  admin.callbackQuery(/^sdel:([0-9a-f]+)$/, async (ctx) => {
    const batch = ctx.match[1]!;
    const where = { id: { startsWith: `tgs-${batch}-` } };
    try {
      await prisma.card.deleteMany({ where });
    } catch {
      // Ситуации уже выпадали в играх — прячем
      const drafts = await draftsPack();
      await prisma.card.updateMany({ where, data: { isActive: false, packId: drafts.id } });
    }
    await ctx.editMessageText('🗑 Ситуации удалены').catch(() => {});
    await ctx.answerCallbackQuery({ text: 'Удалено' });
  });

  return composer;
};
