/**
 * מכין תמונה בדפדפן לפני ההעלאה: מקטין ל-1600px לכל היותר וממיר ל-WEBP.
 *
 * למה: תמונות מוצר הן רוב התעבורה כשמבקרים גולשים בחנות (Supabase Storage). במדידה מדצמבר 2026
 * JPEG שהועלו שקלו בממוצע 146KB ו-PNG כ-1MB, לעומת 45KB ל-WEBP. 1600px מספיקים לתצוגה חדה
 * גם במסכי רטינה, כי התמונה הגדולה ביותר בחנות מוצגת ברוחב של כ-800px.
 *
 * WEBP שומר על שקיפות של PNG. דפדפן שלא יודע לקודד WEBP (Safari ישן) מקבל JPEG על רקע לבן.
 * אם ההמרה נכשלת או לא מקטינה — מחזיר את הקובץ המקורי, והשרת יחזיר שגיאה אם הוא גדול מדי.
 */
const SKIP_BELOW_BYTES = 120 * 1024;
const MAX_SIDE = 1600;
const CONVERTIBLE = new Set(['image/jpeg', 'image/png', 'image/webp']);

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

export async function shrinkImageIfNeeded(file: File): Promise<File> {
  // GIF (אנימציה) ו-AVIF נשארים כמו שהם
  if (!CONVERTIBLE.has(file.type)) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size <= SKIP_BELOW_BYTES) {
      bitmap.close();
      return file;
    }
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    let blob = await toBlob(canvas, 'image/webp', 0.82);
    let type = 'image/webp';
    if (!blob || blob.type !== 'image/webp') {
      // אין קידוד WEBP: JPEG על רקע לבן (ל-PNG שקוף)
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      blob = await toBlob(canvas, 'image/jpeg', 0.85);
      type = 'image/jpeg';
    }
    bitmap.close();
    if (!blob || blob.size >= file.size) return file;
    const ext = type === 'image/webp' ? 'webp' : 'jpg';
    return new File([blob], `${file.name.replace(/\.\w+$/, '')}.${ext}`, { type });
  } catch {
    return file;
  }
}
