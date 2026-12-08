/**
 * תמונות צמחים שנוצרו ב-AI (סקריפט scripts/ops/ai-plant-images.ts, דצמבר 2026).
 *
 * הן מחליפות תמונות שהועתקו מאתרים חיצוניים (זכויות יוצרים), ומוצגות בחנות עם התווית
 * "תמונה להמחשה" — כדי שהלקוח יידע שזו לא תמונה של הצמח שבמשתלה, ובעל המשתלה יעודד להעלות תמונה משלו.
 *
 * הזיהוי לפי הנתיב באחסון (catalog/ai/<plantId>.webp), בלי עמודה במסד: התמונה שמוצגת במוצר
 * מגיעה מגרסת הקטלוג הנעוצה או מתמונה שהמשתלה העלתה, והנתיב נשאר נכון בכל המקרים.
 */
export const AI_IMAGE_STORAGE_DIR = 'catalog/ai';
const MARKER = `/${AI_IMAGE_STORAGE_DIR}/`;

export function isAiImage(url: string | null | undefined): boolean {
  return Boolean(url && url.includes(MARKER));
}

/** תנאי Prisma לצמחים שהתמונה שלהם היא תמונת AI */
export const aiImageWhere = { imageUrl: { contains: MARKER } } as const;

export const AI_IMAGE_LABEL = 'תמונה להמחשה';
