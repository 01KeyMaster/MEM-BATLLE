// Тесты движка: целые партии с ускоренными таймерами и хранилищем в памяти.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MemeCardDto } from '@meme/shared';
import { GameRoom, type GameRoomDeps } from './GameRoom.ts';
import type { GameStore } from './store.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const card = (id: string): MemeCardDto => ({
  id, imageUrl: null, text: id, rarity: 'COMMON',
  pack: { id: 'base', title: 'Базовый', iconUrl: null, isPaid: false },
});

const memoryStore = () => {
  let n = 0;
  const id = (p: string) => `${p}${++n}`;
  const log = { votes: 0, plays: 0, gameEnds: [] as string[][] };
  const store: GameStore = {
    addPlayer: async () => id('player'),
    removePlayer: async () => {},
    updatePlayer: async () => {},
    updateRoom: async () => {},
    createRound: async () => id('round'),
    createPlay: async () => { log.plays++; return id('play'); },
    startVoting: async () => {},
    createVote: async () => { log.votes++; },
    finishRound: async () => {},
    recordRoundWins: async () => {},
    recordGameEnd: async (_u, winners) => { log.gameEnds.push(winners); },
  };
  return { store, log };
};

const makeRoom = (opts: Partial<GameRoomDeps> = {}, winScore = 2) => {
  const { store, log } = memoryStore();
  let closed = false;
  const room = new GameRoom('room1', 'CODE1234', 'u1', winScore, {
    store,
    // У каждого игрока своя колода из 24 карт
    loadDeck: async (userId) => Array.from({ length: 24 }, (_, i) => card(`${userId}-c${i}`)),
    loadSituations: async () => [{ id: 's1', text: 'Ситуация 1' }, { id: 's2', text: 'Ситуация 2' }],
    onChange: () => {},
    onClosed: () => { closed = true; },
    timings: { play: 80, vote: 80, results: 20, lobbyGrace: 30, friendsLobbyGrace: 30, abandonGrace: 50, botMinDelay: 1, botMaxDelay: 5 },
    ...opts,
  });
  return { room, log, isClosed: () => closed };
};

const join3 = async (room: GameRoom) => {
  for (const u of ['u1', 'u2', 'u3']) {
    assert.deepEqual(await room.join({ id: u, name: u, photoUrl: null }), { ok: true });
  }
};

test('нельзя начать игру меньше чем втроём и не хозяину', async () => {
  const { room } = makeRoom();
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  await room.join({ id: 'u2', name: 'u2', photoUrl: null });
  assert.equal((await room.start('u1')).ok, false);
  await room.join({ id: 'u3', name: 'u3', photoUrl: null });
  assert.equal((await room.start('u2')).ok, false); // не хозяин
  assert.equal((await room.start('u1')).ok, true);
  assert.equal(room.snapshotFor('u1').hand.length, 6);
  room.dispose();
});

test('полный раунд: ходы, анонимное голосование, очко победителю', async () => {
  const { room } = makeRoom();
  await join3(room);
  await room.start('u1');

  // Пока идут ходы, карт на столе не видно
  for (const u of ['u1', 'u2', 'u3']) {
    const hand = room.snapshotFor(u).hand;
    assert.equal((await room.play(u, hand[0]!.id)).ok, true);
  }
  // Все походили — сразу голосование
  const s1 = room.snapshotFor('u1');
  assert.equal(s1.round?.phase, 'VOTING');
  assert.equal(s1.round?.plays.length, 3);
  assert.equal(s1.round?.plays[0]?.authorId, undefined, 'авторы скрыты при голосовании');

  const playOf = (u: string) => room.snapshotFor(u).round!.plays.find((p) => p.mine)!.playId;
  // За свою карту голосовать нельзя
  assert.equal((await room.vote('u1', playOf('u1'))).ok, false);
  // u1 и u3 голосуют за u2, u2 — за u1
  await room.vote('u1', playOf('u2'));
  await room.vote('u3', playOf('u2'));
  assert.equal((await room.vote('u3', playOf('u1'))).ok, false, 'второй голос не принимается');
  await room.vote('u2', playOf('u1'));

  const res = room.snapshotFor('u2');
  assert.equal(res.round?.phase, 'RESULTS');
  const u2 = res.players.find((p) => p.name === 'u2')!;
  assert.equal(u2.score, 1);
  assert.deepEqual(res.round?.winnerIds, [u2.id]);
  // Добрал карту: снова 6
  assert.equal(res.hand.length, 6);
  room.dispose();
});

test('ничья: очко всем лидерам', async () => {
  const { room } = makeRoom();
  await join3(room);
  await room.start('u1');
  for (const u of ['u1', 'u2', 'u3']) await room.play(u, room.snapshotFor(u).hand[0]!.id);
  const playOf = (u: string) => room.snapshotFor(u).round!.plays.find((p) => p.mine)!.playId;
  // Каждый получает по 1 голосу
  await room.vote('u1', playOf('u2'));
  await room.vote('u2', playOf('u3'));
  await room.vote('u3', playOf('u1'));
  const scores = room.snapshotFor('u1').players.map((p) => p.score);
  assert.deepEqual(scores, [1, 1, 1]);
  room.dispose();
});

test('чужую карту или карту не из руки положить нельзя', async () => {
  const { room } = makeRoom();
  await join3(room);
  await room.start('u1');
  const otherCard = room.snapshotFor('u2').hand[0]!.id;
  assert.equal((await room.play('u1', otherCard)).ok, false);
  assert.equal((await room.play('u1', 'fake')).ok, false);
  room.dispose();
});

test('не успел — карта кладётся сама; игра идёт до победы', async () => {
  const { room, log } = makeRoom();
  await join3(room);
  await room.start('u1');
  // Никто ничего не делает: таймеры сами кладут карты, голосов нет → очков нет
  await sleep(250);
  assert.ok(log.plays >= 3, 'карты положены автоматически');
  assert.equal(room.snapshotFor('u1').players.every((p) => p.score === 0), true);
  room.dispose();
});

test('вышел посреди игры — играет бот, вернулся — снова сам', async () => {
  const { room, log } = makeRoom({}, 2);
  await join3(room);
  await room.start('u1');
  await room.disconnect('u3');
  assert.equal(room.snapshotFor('u1').players[2]!.controlledByBot, true);

  // u1 и u2 ходят, бот за u3 тоже
  await room.play('u1', room.snapshotFor('u1').hand[0]!.id);
  await room.play('u2', room.snapshotFor('u2').hand[0]!.id);
  await sleep(30);
  assert.equal(room.snapshotFor('u1').round?.phase, 'VOTING');

  // Бот голосует сам
  await sleep(30);
  assert.ok(log.votes >= 1);

  await room.join({ id: 'u3', name: 'u3', photoUrl: null });
  assert.equal(room.snapshotFor('u1').players[2]!.controlledByBot, false);
  room.dispose();
});

test('в начатую игру без ботов новый игрок не попадёт', async () => {
  const { room } = makeRoom();
  await join3(room);
  await room.start('u1');
  assert.equal((await room.join({ id: 'u9', name: 'u9', photoUrl: null })).ok, false);
  room.dispose();
});

test('хозяин ушёл из лобби — хозяином становится следующий', async () => {
  const { room } = makeRoom();
  await join3(room);
  await room.leave('u1');
  const s = room.snapshotFor('u2');
  assert.equal(s.players.length, 2);
  assert.equal(s.players.find((p) => p.isHost)?.name, 'u2');
  room.dispose();
});

test('все ушли — комната закрывается', async () => {
  const { room, isClosed } = makeRoom();
  await join3(room);
  await room.start('u1');
  for (const u of ['u1', 'u2', 'u3']) await room.disconnect(u);
  await sleep(120);
  assert.equal(isClosed(), true);
  assert.equal(room.status, 'ABANDONED');
});

test('партия до победы с ботами за всех', async () => {
  const { room, log } = makeRoom({}, 2);
  await join3(room);
  await room.start('u1');
  // Все трое «вышли» — за всех играют боты, но комната ещё не закрыта (abandonGrace)
  // Поэтому проверяем на версии с долгим abandonGrace
  room.dispose();

  const long = makeRoom({ timings: { play: 50, vote: 50, results: 5, lobbyGrace: 30, friendsLobbyGrace: 30, abandonGrace: 60_000, botMinDelay: 1, botMaxDelay: 3 } }, 2);
  await join3(long.room);
  await long.room.start('u1');
  for (const u of ['u1', 'u2', 'u3']) await long.room.disconnect(u);
  for (let i = 0; i < 100 && long.room.status !== 'FINISHED'; i++) await sleep(20);
  assert.equal(long.room.status, 'FINISHED');
  assert.ok(long.room.players.some((p) => p.score >= 2));
  assert.equal(long.log.gameEnds.length, 1, 'статистика записана один раз');
  long.room.dispose();
  void log;
});

// ── Этап 5: боты на пустых местах ──────────────────────────────

const botTimings = { play: 50, vote: 50, results: 5, lobbyGrace: 30, friendsLobbyGrace: 30, abandonGrace: 60_000, botMinDelay: 1, botMaxDelay: 3, botFill: 40 };

test('не набралось 3 игрока за отведённое время — добавляются боты', async () => {
  const { room } = makeRoom({ timings: botTimings });
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  assert.ok(room.snapshotFor('u1').botFillAt, 'в лобби идёт отсчёт');
  await sleep(80);
  const s = room.snapshotFor('u1');
  assert.equal(s.players.length, 3);
  assert.equal(s.players.filter((p) => p.isBot).length, 2);
  assert.equal(s.botFillAt, null);
  room.dispose();
});

test('живой игрок вытесняет бота', async () => {
  const { room } = makeRoom({ timings: botTimings });
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  await sleep(80);
  await room.join({ id: 'u2', name: 'u2', photoUrl: null });
  const s = room.snapshotFor('u1');
  assert.equal(s.players.length, 3);
  assert.equal(s.players.filter((p) => p.isBot).length, 1);
  room.dispose();
});

test('хозяин может добавить ботов сразу, другой игрок — нет', async () => {
  const { room } = makeRoom({ timings: { ...botTimings, botFill: 60_000 } });
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  await room.join({ id: 'u2', name: 'u2', photoUrl: null });
  assert.equal((await room.addBotsNow('u2')).ok, false);
  assert.equal((await room.addBotsNow('u1')).ok, true);
  assert.equal(room.snapshotFor('u1').players.length, 3);
  room.dispose();
});

test('один человек с ботами доигрывает партию до победы', async () => {
  const { room, log } = makeRoom({ timings: botTimings }, 2);
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  await room.addBotsNow('u1');
  assert.equal((await room.start('u1')).ok, true);
  // Человек всегда кладёт первую карту и голосует за первую чужую
  for (let i = 0; i < 200 && room.status !== 'FINISHED'; i++) {
    const s = room.snapshotFor('u1');
    if (s.round?.phase === 'PLAYING' && !s.round.myPlayCardId) await room.play('u1', s.hand[0]!.id);
    if (s.round?.phase === 'VOTING' && !s.round.myVotePlayId) {
      const other = s.round.plays.find((p) => !p.mine);
      if (other) await room.vote('u1', other.playId);
    }
    await sleep(10);
  }
  assert.equal(room.status, 'FINISHED');
  assert.equal(log.gameEnds.length, 1);
  room.dispose();
});

test('пустую комнату, в которую никто не зашёл, закрываем', async () => {
  const { isClosed } = makeRoom({ timings: { ...botTimings, abandonGrace: 30, friendsLobbyGrace: 30 } });
  await sleep(60);
  assert.equal(isClosed(), true);
});

// ── Этап 6: случайная игра ─────────────────────────────────────

const randomRoom = (timings = {}) => makeRoom({ mode: 'RANDOM', timings: { ...botTimings, ...timings } });

test('случайная игра: через отсчёт добивается ботами и стартует сама', async () => {
  const { room } = randomRoom();
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  await room.join({ id: 'u2', name: 'u2', photoUrl: null });
  assert.equal(room.snapshotFor('u1').mode, 'RANDOM');
  assert.ok(room.snapshotFor('u1').botFillAt, 'идёт отсчёт до старта');
  // Вручную начать или позвать ботов нельзя
  assert.equal((await room.start('u1')).ok, false);
  assert.equal((await room.addBotsNow('u1')).ok, false);
  await sleep(80);
  assert.equal(room.status, 'PLAYING');
  assert.equal(room.players.filter((p) => p.isBot).length, 1);
  room.dispose();
});

test('случайная игра: 3 живых игрока — всё равно ждём отсчёт, ботов не добавляем', async () => {
  const { room } = randomRoom();
  await join3(room);
  assert.equal(room.status, 'LOBBY');
  await sleep(80);
  assert.equal(room.status, 'PLAYING');
  assert.equal(room.players.some((p) => p.isBot), false);
  room.dispose();
});

test('случайная игра: полный стол стартует сразу', async () => {
  const { room } = randomRoom({ botFill: 60_000 });
  for (let i = 1; i <= 6; i++) await room.join({ id: `u${i}`, name: `u${i}`, photoUrl: null });
  assert.equal(room.status, 'PLAYING');
  room.dispose();
});

test('бронь места: не подключился — место освобождается', async () => {
  const { room } = randomRoom({ botFill: 60_000 });
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  await room.join({ id: 'u2', name: 'u2', photoUrl: null }, { reserve: true });
  assert.equal(room.players.length, 2);
  await sleep(60); // lobbyGrace = 30
  assert.equal(room.players.length, 1);
  room.dispose();
});

test('бронь места: подключился вовремя — остаётся', async () => {
  const { room } = randomRoom({ botFill: 60_000 });
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  await room.join({ id: 'u2', name: 'u2', photoUrl: null }, { reserve: true });
  await room.join({ id: 'u2', name: 'u2', photoUrl: null });
  await sleep(60);
  assert.equal(room.players.length, 2);
  assert.equal(room.players[1]!.connected, true);
  room.dispose();
});

// ── Приглашения: хозяин свернул игру, чтобы позвать друзей ─────

test('лобби с друзьями ждёт свернувшего игру хозяина и не закрывается', async () => {
  const { room, isClosed } = makeRoom({ timings: { ...botTimings, lobbyGrace: 10, friendsLobbyGrace: 200, botFill: 60_000 } });
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  await room.disconnect('u1'); // открыл выбор чата — игра свернулась
  await sleep(60); // дольше обычного lobbyGrace
  assert.equal(isClosed(), false, 'комната жива');
  assert.equal(room.hasActivePlayer('u1'), true, 'хозяин всё ещё в комнате');
  assert.deepEqual(await room.join({ id: 'u2', name: 'u2', photoUrl: null }), { ok: true }, 'друг заходит по ссылке');
  await room.join({ id: 'u1', name: 'u1', photoUrl: null }); // хозяин вернулся
  assert.equal(room.snapshotFor('u1').players.find((p) => p.isHost)?.name, 'u1');
  room.dispose();
});

test('сам вышел из игры — обратно автоматически не возвращаем', async () => {
  const { room } = makeRoom({ timings: botTimings });
  await join3(room);
  await room.start('u1');
  await room.leave('u2');
  assert.equal(room.hasActivePlayer('u2'), false);
  assert.equal(room.hasActivePlayer('u1'), true);
  room.dispose();
});

test('победа — когда ОДИН игрок набрал нужные очки, а не в сумме', async () => {
  const { room } = makeRoom({ timings: { ...botTimings, results: 5 } }, 3);
  await join3(room);
  await room.start('u1');
  const playOf = (u: string) => room.snapshotFor(u).round!.plays.find((p) => p.mine)!.playId;
  const round = async () => {
    for (let i = 0; i < 50 && room.snapshotFor('u1').round?.phase !== 'PLAYING'; i++) await sleep(5);
    for (const u of ['u1', 'u2', 'u3']) await room.play(u, room.snapshotFor(u).hand[0]!.id);
    // Голоса по кругу — у всех по очку
    await room.vote('u1', playOf('u2'));
    await room.vote('u2', playOf('u3'));
    await room.vote('u3', playOf('u1'));
  };
  await round();
  await round();
  // У каждого по 2, в сумме 6 — больше 3, но никто не набрал 3: игра идёт
  assert.deepEqual(room.players.map((p) => p.score), [2, 2, 2]);
  await sleep(20);
  assert.equal(room.status, 'PLAYING');
  await round();
  await sleep(20);
  assert.equal(room.status, 'FINISHED', 'кто-то набрал 3 — конец');
  room.dispose();
});

test('друг пришёл по ссылке посреди игры с ботами — садится на место бота', async () => {
  const { room } = makeRoom({ timings: { ...botTimings, play: 60_000 } });
  await room.join({ id: 'u1', name: 'u1', photoUrl: null });
  await room.addBotsNow('u1');
  await room.start('u1');
  const botBefore = room.players.find((p) => p.isBot)!;
  const handBefore = botBefore.hand.length;
  assert.deepEqual(await room.join({ id: 'u2', name: 'Друг', photoUrl: null }), { ok: true });
  const friend = room.snapshotFor('u2');
  const me = friend.players.find((p) => p.id === friend.youId)!;
  assert.equal(me.name, 'Друг');
  assert.equal(me.isBot, false);
  assert.equal(friend.hand.length, handBefore, 'получил карты бота');
  assert.equal(room.players.filter((p) => p.isBot).length, 1, 'второй бот остался');
  // Ботов больше нет — следующему места нет
  await room.join({ id: 'u3', name: 'u3', photoUrl: null });
  assert.equal((await room.join({ id: 'u4', name: 'u4', photoUrl: null })).ok, false);
  room.dispose();
});
