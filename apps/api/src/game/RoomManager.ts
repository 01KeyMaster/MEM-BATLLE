// Хранит активные комнаты в памяти и связывает движок с базой.
import type { PrismaClient } from '@meme/db';
import { GAME, type MemeCardDto } from '@meme/shared';
import { freeForAll, type CollectionService } from '../services/collection.ts';
import { GameRoom, type RoomMode, type RoomUser, type Situation, type Timings } from './GameRoom.ts';
import { createPrismaGameStore } from './store.ts';
import { generateRoomCode } from './random.ts';

type Options = {
  prisma: PrismaClient;
  collection: CollectionService;
  winScore: number;
  onChange: (room: GameRoom) => void;
  onRemoved?: (code: string) => void;
  timings?: Partial<Timings>;
};

export const createRoomManager = ({ prisma, collection, winScore, onChange, onRemoved, timings }: Options) => {
  const rooms = new Map<string, GameRoom>(); // code → комната
  const store = createPrismaGameStore(prisma);

  // Колода игрока (у ботов, без userId, — из базового и бесплатных паков)
  const loadDeck = async (userId: string): Promise<MemeCardDto[]> => {
    if (!userId) {
      const base = await prisma.card.findMany({
        where: { type: 'MEME', isActive: true, pack: freeForAll },
        take: GAME.DECK_SIZE * 2,
        include: { pack: true },
        orderBy: { id: 'asc' },
      });
      return base.map((c) => ({
        id: c.id, imageUrl: c.imageUrl, text: c.text, rarity: c.rarity,
        pack: { id: c.pack.id, title: c.pack.title, iconUrl: c.pack.iconUrl, isPaid: c.pack.priceStars > 0 },
      }));
    }
    return (await collection.getDeck(userId)).cards;
  };

  // Ситуации: из базовых и бесплатных паков + из паков, которые есть у кого-то из игроков
  const loadSituations = async (userIds: string[]): Promise<Situation[]> => {
    const owned = await prisma.userPack.findMany({ where: { userId: { in: userIds } }, select: { packId: true } });
    const cards = await prisma.card.findMany({
      where: {
        type: 'SITUATION',
        isActive: true,
        pack: { isActive: true, OR: [freeForAll, { id: { in: owned.map((o) => o.packId) } }] },
      },
      select: { id: true, text: true },
    });
    // TODO этап 10: свои ситуации хозяина комнаты
    return cards.filter((c) => c.text).map((c) => ({ id: c.id, text: c.text! }));
  };

  const register = (id: string, code: string, hostUserId: string, mode: RoomMode) => {
    const room = new GameRoom(id, code, hostUserId, winScore, {
      store, loadDeck, loadSituations, onChange, timings, mode,
      onClosed: (r) => {
        r.dispose();
        rooms.delete(r.code);
        onRemoved?.(r.code);
      },
    });
    rooms.set(code, room);
    return room;
  };

  const create = async (hostUserId: string, mode: RoomMode) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateRoomCode();
      const exists = await prisma.room.findUnique({ where: { code } });
      if (exists) continue;
      const row = await prisma.room.create({ data: { code, mode, hostId: hostUserId, winScore } });
      return register(row.id, code, hostUserId, mode);
    }
    throw new Error('Не удалось придумать код комнаты');
  };

  // Подбор идёт строго по одному, чтобы двое не создали две полупустые комнаты
  let matchQueue: Promise<unknown> = Promise.resolve();

  // Случайная комната: самая заполненная из открытых, иначе новая.
  // Место сразу резервируется — пока игрок подключается, его не займут.
  const findRandom = async (user: RoomUser): Promise<GameRoom> => {
    const open = [...rooms.values()].filter((r) => r.mode === 'RANDOM' && r.status === 'LOBBY');
    const mine = open.find((r) => r.players.some((p) => p.userId === user.id));
    if (mine) return mine;

    const candidates = open
      .filter((r) => r.players.length < GAME.MAX_PLAYERS)
      .sort((a, b) => b.players.length - a.players.length);
    for (const room of candidates) {
      if ((await room.join(user, { reserve: true })).ok) return room;
    }
    const room = await create(user.id, 'RANDOM');
    const res = await room.join(user, { reserve: true });
    if (!res.ok) throw new Error(res.error);
    return room;
  };

  return {
    // Новая комната с друзьями
    create: (hostUserId: string) => create(hostUserId, 'FRIENDS'),

    // «Найти игру»
    findRandom(user: RoomUser) {
      const next = matchQueue.then(() => findRandom(user));
      matchQueue = next.catch(() => undefined);
      return next;
    },

    get: (code: string) => rooms.get(code),

    // Комната, где игрок сейчас сидит (свернул игру — вернём его обратно)
    findByUser: (userId: string) => [...rooms.values()].find((r) => r.hasActivePlayer(userId)),

    // После перезапуска сервера игры из памяти потеряны — закрываем их в базе
    async closeStale() {
      const { count } = await prisma.room.updateMany({
        where: { status: { in: ['LOBBY', 'PLAYING'] } },
        data: { status: 'ABANDONED', finishedAt: new Date() },
      });
      return count;
    },

    disposeAll() {
      for (const room of rooms.values()) room.dispose();
      rooms.clear();
    },
  };
};

export type RoomManager = ReturnType<typeof createRoomManager>;
