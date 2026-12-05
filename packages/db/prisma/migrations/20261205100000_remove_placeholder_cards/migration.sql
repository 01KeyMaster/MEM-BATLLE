-- Убираем все карты, которые добавлял не админ: заглушки базового пака (seed и папка content),
-- карты демо-паков. Карты админа из бота (id «tg-…», «tgs-…») не трогаем.
CREATE TEMP TABLE placeholder_cards AS
SELECT "id" FROM "Card"
WHERE "id" LIKE 'base-meme-%' OR "id" LIKE 'base-sit-%' OR "id" LIKE 'base--%'
   OR "id" LIKE 'office-%' OR "id" LIKE 'cats--%';

-- Из колод игроков — убираем
DELETE FROM "DeckCard" WHERE "cardId" IN (SELECT "id" FROM placeholder_cards);

-- Те, что ни разу не были в играх, — стираем совсем
DELETE FROM "Card" c
WHERE c."id" IN (SELECT "id" FROM placeholder_cards)
  AND NOT EXISTS (SELECT 1 FROM "Play" p WHERE p."cardId" = c."id")
  AND NOT EXISTS (SELECT 1 FROM "Round" r WHERE r."situationCardId" = c."id")
  AND NOT EXISTS (SELECT 1 FROM "UserCard" u WHERE u."cardId" = c."id");

-- Остальные (есть в истории игр) — выключаем: в игре, колодах и боте их больше не видно
UPDATE "Card" SET "isActive" = false WHERE "id" IN (SELECT "id" FROM placeholder_cards);

DROP TABLE placeholder_cards;
