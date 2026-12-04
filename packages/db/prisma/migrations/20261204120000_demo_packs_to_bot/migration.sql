-- Демо-паки переходят под управление админа через бота (slug «tg-…»):
-- папка content и seed больше их не трогают. Заодно — новые названия.
UPDATE "Pack"
SET "slug" = 'tg-office', "title" = 'Сильно мощно', "description" = '', "updatedAt" = NOW()
WHERE "slug" = 'office';

UPDATE "Pack"
SET "slug" = 'tg-cats', "title" = 'Легенды Интернета', "description" = '',
    "sponsorName" = NULL, "sponsorLogoUrl" = NULL, "sponsorUrl" = NULL, "updatedAt" = NOW()
WHERE "slug" = 'cats';
