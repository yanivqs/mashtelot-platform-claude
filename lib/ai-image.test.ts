import { describe, expect, it } from 'vitest';
import { isAiImage } from './ai-image';

describe('isAiImage', () => {
  it('מזהה תמונה מתיקיית ה-AI באחסון', () => {
    expect(isAiImage('https://x.supabase.co/storage/v1/object/public/uploads/catalog/ai/abc.webp')).toBe(true);
  });
  it('תמונה רגילה, תמונת משתלה או בלי תמונה — לא', () => {
    expect(isAiImage('https://x.supabase.co/storage/v1/object/public/uploads/catalog/plants/abc.jpg')).toBe(false);
    expect(isAiImage('https://x.supabase.co/storage/v1/object/public/uploads/nurseries/n1/products/ai-photo.webp')).toBe(false);
    expect(isAiImage(null)).toBe(false);
  });
});
