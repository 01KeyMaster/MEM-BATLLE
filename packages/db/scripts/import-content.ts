// Импорт твоих паков из папки content/packs в базу.
// Запуск: pnpm content:import            — все паки
//         pnpm content:import office     — один пак (по имени папки)
//
// Структура пака:
//   content/packs/<slug>/pack.json       — описание пака (мемы перечислять не обязательно)
//   content/packs/<slug>/situations.txt  — ситуации, по одной на строку (# — комментарий)
//   content/packs/<slug>/memes/*         — картинки мемов (jpg/png/webp/heic/svg, любого размера:
//                                          скрипт сам обрежет под карту 4:5 и сожмёт)
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { config } from 'dotenv';
import { z } from 'zod';
import { GAME } from '@meme/shared';
import { createPrisma, makeCardImage, makeIconImage } from '../src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '../../..');
config({ path: path.join(ROOT, '.env'), quiet: true });

const CONTENT_DIR = path.resolve(ROOT, process.env.CONTENT_DIR ?? 'content');
const UPLOADS_DIR = path.resolve(ROOT, process.env.UPLOADS_DIR ?? 'uploads');
const MAX_IMAGE_BYTES = 30 * 1024 * 1024; // исходник; на выходе будет ~50–150 КБ
const IMAGE_EXT = new Set(['.webp', '.png', '.jpg', '.jpeg', '.heic', '.heif', '.avif', '.gif', '.svg']);


// ── Формат pack.json ─────────────────────────────────────────

const LicenseFields = {
  source: z.string().min(1, 'укажи source — откуда картинка'),
  license: z.string().min(1, 'укажи license'),
  author: z.string().optional(),
};

const PackFileSchema = z.object({
  title: z.string().min(1),
  description: z.string().default(''),
  priceStars: z.number().int().min(0).default(0),
  tier: z.enum(['STANDARD', 'SUPER']).default('STANDARD'),
  isBase: z.boolean().default(false),
  isActive: z.boolean().default(true),
  sortOrder: z.number().int().default(100),
  iconFile: z.string().optional(),
  sponsor: z
    .object({ name: z.string().min(1), logoFile: z.string().optional(), url: z.string().url().optional() })
    .optional(),
  // Значения по умолчанию для всех мемов пака (можно переопределить у каждого)
  defaults: z.object(LicenseFields).partial().default({}),
  memes: z
    .array(
      z.object({
        file: z.string().min(1),
        text: z.string().optional(),
        rarity: z.enum(['COMMON', 'RARE', 'LEGENDARY']).default('COMMON'),
        ...z.object(LicenseFields).partial().shape,
      }),
    )
    .default([]),
});

// ── Помощники ────────────────────────────────────────────────

const prisma = createPrisma();
const errors: string[] = [];
const fail = (pack: string, msg: string) => errors.push(`[${pack}] ${msg}`);

const shortHash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 10);

// «Кот на диване.jpg» → «kot-na-divane»: имя без пробелов и кириллицы для ссылки и id карты
const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k',
  л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};
const safeName = (file: string) => {
  const base = path.parse(file).name.toLowerCase();
  const latin = [...base].map((c) => TRANSLIT[c] ?? c).join('');
  const clean = latin.replace(/[^a-z0-9]+/g, '-').slice(0, 24).replace(/^-+|-+$/g, ''); // короткое: id карты попадает в кнопки бота (лимит 64 байта)
  return clean || `img-${shortHash(base)}`;
};

// Готовит картинку для игры и возвращает её публичный URL.
// Фото приводится к карте 800×1000 webp (см. packages/db/src/images.ts).
// SVG копируется как есть. square=true — для иконок (квадрат 256×256).
const publishImage = async (slug: string, srcPath: string, label: string, square = false) => {
  const ext = path.extname(srcPath).toLowerCase();
  if (!IMAGE_EXT.has(ext)) {
    fail(slug, `${label}: формат ${ext} не поддерживается (нужен jpg/png/webp/heic/svg)`);
    return null;
  }
  if (!existsSync(srcPath)) {
    fail(slug, `${label}: файл не найден ${path.relative(ROOT, srcPath)}`);
    return null;
  }
  const { size } = await stat(srcPath);
  if (size > MAX_IMAGE_BYTES) {
    fail(slug, `${label}: файл ${(size / 1024 / 1024).toFixed(0)} МБ — слишком большой (максимум 30 МБ)`);
    return null;
  }
  const destDir = path.join(UPLOADS_DIR, 'cards', slug);
  await mkdir(destDir, { recursive: true });
  const name = safeName(srcPath);

  if (ext === '.svg') {
    await copyFile(srcPath, path.join(destDir, `${name}.svg`));
    return `/uploads/cards/${slug}/${name}.svg`;
  }
  try {
    const image = square ? await makeIconImage(srcPath) : await makeCardImage(srcPath);
    await writeFile(path.join(destDir, `${name}.webp`), image);
  } catch (e) {
    const hint = ext === '.heic' || ext === '.heif' ? ' — сохрани фото как JPG (в «Просмотре»: Файл → Экспортировать)' : '';
    fail(slug, `${label}: не получилось прочитать картинку${hint} (${e instanceof Error ? e.message : e})`);
    return null;
  }
  return `/uploads/cards/${slug}/${name}.webp`;
};

// ── Импорт одного пака ──────────────────────────────────────

const importPack = async (slug: string) => {
  const dir = path.join(CONTENT_DIR, 'packs', slug);
  if (!/^[a-z0-9-]{1,20}$/.test(slug)) {
    fail(slug, 'имя папки — до 20 символов: маленькие латинские буквы, цифры и дефис');
    return;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(dir, 'pack.json'), 'utf8'));
  } catch (err) {
    fail(slug, `не читается pack.json: ${err instanceof Error ? err.message : err}`);
    return;
  }
  const parsed = PackFileSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) fail(slug, `pack.json → ${issue.path.join('.')}: ${issue.message}`);
    return;
  }
  const data = parsed.data;
  const errorsBefore = errors.length;

  // Ситуации
  const situationsPath = path.join(dir, 'situations.txt');
  const situations = existsSync(situationsPath)
    ? (await readFile(situationsPath, 'utf8'))
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
    : [];
  for (const s of situations) if (s.length > 200) fail(slug, `ситуация длиннее 200 символов: «${s.slice(0, 40)}…»`);

  // Картинки
  const iconUrl = data.iconFile ? await publishImage(slug, path.join(dir, data.iconFile), 'иконка', true) : null;
  const sponsorLogoUrl = data.sponsor?.logoFile
    ? await publishImage(slug, path.join(dir, data.sponsor.logoFile), 'логотип спонсора', true)
    : null;

  type MemeEntry = (typeof data.memes)[number] & {
    source: string;
    license: string;
    author?: string;
    imageUrl: string | null;
  };
  const memes: MemeEntry[] = [];
  const seenFiles = new Set<string>();
  const memeDeclared = new Set(data.memes.map((m) => m.file)); // описаны в pack.json явно
  for (const m of data.memes) {
    if (seenFiles.has(m.file)) fail(slug, `мем ${m.file} указан дважды`);
    seenFiles.add(m.file);
    const source = m.source ?? data.defaults.source;
    const license = m.license ?? data.defaults.license;
    if (!source || !license) fail(slug, `мем ${m.file}: нет source/license (укажи у мема или в defaults)`);
    const imageUrl = await publishImage(slug, path.join(dir, 'memes', m.file), `мем ${m.file}`);
    memes.push({ ...m, source: source ?? '', license: license ?? '', author: m.author ?? data.defaults.author, imageUrl });
  }

  // Картинки, которые лежат в memes/, но не описаны в pack.json, тоже берём:
  // обычная редкость, без подписи, лицензия — из defaults
  const memesDir = path.join(dir, 'memes');
  if (existsSync(memesDir)) {
    const files = (await readdir(memesDir)).filter((f) => !f.startsWith('.')).sort();
    for (const f of files) {
      if (seenFiles.has(f)) continue;
      if (!IMAGE_EXT.has(path.extname(f).toLowerCase())) {
        console.warn(`⚠️  [${slug}] ${f} — не картинка, пропускаю`);
        continue;
      }
      const source = data.defaults.source;
      const license = data.defaults.license;
      if (!source || !license) {
        fail(slug, `мем ${f}: заполни "defaults": { "source", "license" } в pack.json`);
        continue;
      }
      const imageUrl = await publishImage(slug, path.join(memesDir, f), `мем ${f}`);
      memes.push({ file: f, rarity: 'COMMON', source, license, author: data.defaults.author, imageUrl });
    }
  }

  // Две картинки с одинаковым именем (cat.jpg и cat.png) дали бы одну карту
  const ids = new Set<string>();
  for (const m of memes) {
    const base = safeName(m.file);
    if (ids.has(base)) fail(slug, `картинки «${m.file}» и ещё одна получают одно имя «${base}» — переименуй одну`);
    ids.add(base);
  }

  // Из базового пака собирается колода у новичков и ботов — карт должно хватать
  if (data.isBase && memes.length < GAME.DECK_SIZE) {
    fail(slug, `в базовом паке ${memes.length} мемов, а нужно минимум ${GAME.DECK_SIZE}`);
  }
  if (data.isBase && situations.length < 10) {
    fail(slug, `в базовом паке ${situations.length} ситуаций — добавь хотя бы 10`);
  }

  if (errors.length > errorsBefore) return; // в этом паке ошибки — в базу не пишем

  const packData = {
    title: data.title,
    description: data.description,
    priceStars: data.priceStars,
    tier: data.tier,
    isBase: data.isBase,
    isActive: data.isActive,
    sortOrder: data.sortOrder,
    iconUrl,
    sponsorName: data.sponsor?.name ?? null,
    sponsorLogoUrl,
    sponsorUrl: data.sponsor?.url ?? null,
  };

  await prisma.$transaction(async (tx) => {
    // Правило: папка СОЗДАЁТ пак и карты, а менять их дальше можно в боте.
    // Поэтому у существующего пака название, цену и «включён ли» не трогаем.
    const pack = await tx.pack.upsert({
      where: { slug },
      update: { ...(iconUrl && { iconUrl }), ...(sponsorLogoUrl && { sponsorLogoUrl }) },
      create: { slug, ...packData },
    });

    const cards = [
      ...memes.map((m) => ({
        id: `${slug}--${safeName(m.file)}`,
        type: 'MEME' as const,
        text: m.text ?? null,
        rarity: m.rarity,
        imageUrl: m.imageUrl,
        source: m.source,
        license: m.license,
        author: m.author ?? null,
      })),
      ...situations.map((text) => ({
        id: `${slug}--sit-${shortHash(text)}`,
        type: 'SITUATION' as const,
        text,
        rarity: 'COMMON' as const,
        imageUrl: null,
        source: 'текст автора',
        license: 'own',
        author: null,
      })),
    ];

    for (const card of cards) {
      // У существующей карты обновляем картинку и источник; подпись и редкость — только
      // если они явно указаны в pack.json. Удалённую в боте карту обратно не включаем.
      const declared = memes.find((m) => `${slug}--${safeName(m.file)}` === card.id && memeDeclared.has(m.file));
      await tx.card.upsert({
        where: { id: card.id },
        update: {
          imageUrl: card.imageUrl,
          source: card.source,
          license: card.license,
          author: card.author,
          ...(declared?.text !== undefined && { text: declared.text }),
          ...(declared && { rarity: card.rarity }),
        },
        create: { ...card, packId: pack.id, isActive: true },
      });
    }

    // Карты, которые убрали из папки, не удаляем (они есть в истории игр), а выключаем.
    // Трогаем только карты из папки (id «<пак>--…») — карты, добавленные через бота, не наши.
    const { count } = await tx.card.updateMany({
      where: { packId: pack.id, id: { startsWith: `${slug}--`, notIn: cards.map((c) => c.id) }, isActive: true },
      data: { isActive: false },
    });

    console.log(
      `✅ ${slug}: «${data.title}» — мемов ${memes.length}, ситуаций ${situations.length}` +
        (count ? `, выключено старых карт ${count}` : ''),
    );
  });
};

// ── Запуск ──────────────────────────────────────────────────

const main = async () => {
  const packsDir = path.join(CONTENT_DIR, 'packs');
  if (!existsSync(packsDir)) {
    console.error(`❌ Нет папки ${path.relative(ROOT, packsDir)}. Пример: content-example/packs`);
    process.exit(1);
  }
  const only = process.argv[2];
  const slugs = only
    ? [only]
    : (await readdir(packsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);

  for (const slug of slugs) await importPack(slug);

  if (errors.length) {
    console.error('\n❌ Ошибки (эти паки не загружены):');
    for (const e of errors) console.error('   ' + e);
    process.exitCode = 1;
  }
};

main()
  .catch((e) => {
    const unreachable = e instanceof Error && 'code' in e && e.code === 'P1001';
    console.error(unreachable ? '❌ База данных не запущена — сначала pnpm start или pnpm db:up' : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
