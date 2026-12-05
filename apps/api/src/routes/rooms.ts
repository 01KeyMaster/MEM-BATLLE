import type { FastifyInstance } from 'fastify';
import type { AppConfigDto } from '@meme/shared';
import type { RoomManager } from '../game/RoomManager.ts';
import { env } from '../env.ts';

export const roomRoutes = async (app: FastifyInstance, { rooms }: { rooms: RoomManager }) => {
  // Создать комнату с друзьями → клиент получает код и подключается по WebSocket
  app.post('/rooms', async (request) => {
    const room = await rooms.create(request.user.id);
    return { code: room.code };
  });

  // «Найти игру»: сервер подбирает случайную комнату и бронирует место
  app.post('/rooms/random', async (request) => {
    const u = request.user;
    const room = await rooms.findRandom({ id: u.id, name: u.firstName, photoUrl: u.photoUrl });
    return { code: room.code };
  });

  // В какой комнате я сейчас (null — ни в какой)
  app.get('/rooms/current', async (request) => ({ code: rooms.findByUser(request.user.id)?.code ?? null }));

  // Данные для ссылок-приглашений
  app.get('/config', async (): Promise<AppConfigDto> => ({
    botUsername: env.botUsername,
    miniAppShortName: env.miniAppShortName,
    // На Маке адрес туннеля меняется при каждом запуске, и BotFather легко забыть обновить —
    // поэтому в разработке приглашаем через бота, он всегда знает свежий адрес
    directLink: env.isProduction && Boolean(env.miniAppShortName),
  }));
};
