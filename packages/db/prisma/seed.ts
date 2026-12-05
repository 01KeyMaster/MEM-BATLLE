// Seed: создаёт пустой базовый пак, если его ещё нет.
// Карты сюда не добавляем — их добавляет админ через бота (/packs, фото, текст).
// Запуск: pnpm db:seed. Можно запускать повторно.
import path from 'node:path';
import { config } from 'dotenv';
import { createPrisma, CardType, PackTier } from '../src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '../../..');
config({ path: path.join(ROOT, '.env'), quiet: true });

const prisma = createPrisma();

const main = async () => {
  // update: {} — если пак уже есть, не трогаем его (могли поменять в боте)
  await prisma.pack.upsert({
    where: { slug: 'base' },
    update: {},
    create: {
      slug: 'base',
      title: 'Базовый',
      description: 'Бесплатный пак, есть у всех',
      priceStars: 0,
      tier: PackTier.STANDARD,
      isBase: true,
      sortOrder: 0,
    },
  });

  const [packs, memes, situations] = await Promise.all([
    prisma.pack.count({ where: { isActive: true } }),
    prisma.card.count({ where: { type: CardType.MEME, isActive: true } }),
    prisma.card.count({ where: { type: CardType.SITUATION, isActive: true } }),
  ]);
  console.log(`✅ Карты в игре: паков ${packs}, мемов ${memes}, ситуаций ${situations}`);
};

main()
  .catch((err) => {
    console.error('❌ Ошибка seed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
