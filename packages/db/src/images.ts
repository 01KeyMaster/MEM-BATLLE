// Подготовка картинок для карт — одна для бота-админки и для импорта из папки.
import sharp from 'sharp';

// Карта в игре — 4:5 (чуть вытянутая)
export const CARD_W = 800;
export const CARD_H = 1000;

// Любая картинка → карта 800×1000 webp.
// Если пропорции близки к 4:5 — обрезаем по центру интересного.
// Если картинка широкая/узкая — кладём её целиком, а поля заполняем размытой копией.
export const makeCardImage = async (input: Buffer | string): Promise<Buffer> => {
  const upright = await sharp(input).rotate().toBuffer(); // учитывает поворот фото с телефона
  const { width = 1, height = 1 } = await sharp(upright).metadata();
  const ratio = width / height / (CARD_W / CARD_H);

  if (ratio > 0.85 && ratio < 1.18) {
    return sharp(upright)
      .resize(CARD_W, CARD_H, { fit: 'cover', position: 'attention' })
      .webp({ quality: 82 })
      .toBuffer();
  }
  const background = await sharp(upright)
    .resize(CARD_W, CARD_H, { fit: 'cover' })
    .blur(30)
    .modulate({ brightness: 0.8 })
    .toBuffer();
  const picture = await sharp(upright).resize(CARD_W, CARD_H, { fit: 'inside' }).toBuffer();
  return sharp(background).composite([{ input: picture, gravity: 'center' }]).webp({ quality: 82 }).toBuffer();
};

// Иконка пака или логотип спонсора — квадрат 256×256
export const makeIconImage = (input: Buffer | string): Promise<Buffer> =>
  sharp(input).rotate().resize(256, 256, { fit: 'cover', position: 'attention' }).webp({ quality: 85 }).toBuffer();

// Превью для отправки в Telegram (он не умеет показывать SVG и webp как фото)
export const makePreview = (input: Buffer | string): Promise<Buffer> =>
  sharp(input).resize(400, 500, { fit: 'inside' }).flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toBuffer();
