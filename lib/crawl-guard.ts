/**
 * הגנה מפני סריקה של צירופים אינסופיים בקטלוג ומפני הצפת בקשות.
 *
 * רקע (דצמבר 2026): סורק עבר על אינסוף צירופי סינון של /catalog. כל כתובת חדשה עקפה את מטמון הדפים
 * וגרמה לעשרות GB תעבורת מסד ביום. כאן שתי שכבות שרצות ב-Proxy לפני כל עבודה:
 *
 * 1. guardCatalogQuery: רק פרמטרים שהקטלוג מכיר. פרמטר לא מוכר, ערך לא חוקי, מסנן מעבר למכסה
 *    או חיפוש ארוך מדי מוסרים/מקוצרים, והמשתמש מופנה לכתובת הנקייה. כך כל כתובת "ממוצאת" מתכנסת
 *    למספר סופי של כתובות, בלי להציג דף שגיאה לאדם שבחר הרבה מסננים.
 *    פרמטרי מעקב של קמפיינים (utm_*, fbclid, gclid…) נשמרים, כדי לא לשבור ייחוס פרסום.
 * 2. RateLimiter: הגבלת קצב לפי IP בזיכרון של המופע. זו לא הגנה מוחלטת (כל מופע סופר לבד),
 *    אבל היא עוצרת סורק בודד שמנסה מאות דפים בדקה.
 */
import { PLANT_FACETS } from '@/lib/plant-facets';
import { CATALOG_SORTS } from '@/lib/catalog-filter';
import { parseLetter } from '@/lib/alphabet';

/** מקסימום מסנני צמחים בבת אחת. אדם כמעט לא משלב יותר; סורק משלב הכול. */
export const MAX_FACETS = 4;
export const MAX_QUERY_LENGTH = 80;
export const MAX_PAGE = 300;

const TRACKING = /^(utm_[a-z]+|fbclid|gclid|gbraid|wbraid|msclkid|ttclid|mc_cid|mc_eid|_ga|_gl)$/i;
const SORTS = new Set<string>(CATALOG_SORTS.map((s) => s.key));
const FACETS = new Map(PLANT_FACETS.map((f) => [f.key as string, f]));

export type CatalogGuardResult = { action: 'ok' } | { action: 'redirect'; search: string };

/** בודק את ה-query של /catalog. redirect = יש מה לנקות (search כולל '?' או ריק). */
export function guardCatalogQuery(params: URLSearchParams): CatalogGuardResult {
  const clean = new URLSearchParams();
  let changed = false;
  let facets = 0;

  for (const [key, raw] of params) {
    const value = raw.trim();
    // פרמטר כפול: נשאר רק הראשון
    if (clean.has(key)) {
      changed = true;
      continue;
    }
    if (TRACKING.test(key)) {
      clean.set(key, raw);
      continue;
    }
    if (!value || !isValid(key, value)) {
      changed = true;
      continue;
    }
    if (key === 'page' && Number(value) > MAX_PAGE) {
      changed = true;
      continue;
    }
    if (FACETS.has(key) && ++facets > MAX_FACETS) {
      changed = true;
      continue;
    }
    if (key === 'q' && value.length > MAX_QUERY_LENGTH) {
      clean.set(key, value.slice(0, MAX_QUERY_LENGTH));
      changed = true;
      continue;
    }
    clean.set(key, raw);
  }

  if (!changed) return { action: 'ok' };
  const search = clean.toString();
  return { action: 'redirect', search: search ? `?${search}` : '' };
}

function isValid(key: string, value: string): boolean {
  switch (key) {
    case 'q':
      return true;
    case 'category':
    case 'brand':
      return value.length <= 120;
    case 'letter':
      return parseLetter(value) !== null;
    case 'sort':
      return SORTS.has(value);
    case 'page':
      return /^[1-9]\d{0,4}$/.test(value);
  }
  const facet = FACETS.get(key);
  if (!facet) return false;
  if (facet.mode === 'exact') return value.length <= 60;
  return facet.buckets?.some((b) => b.key === value) ?? false;
}

/** מונה בקשות לכל מפתח (IP) בחלון קבוע. */
export class RateLimiter {
  private hits = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** true = מותר; false = חרג מהמכסה בחלון הנוכחי. */
  allow(key: string, now = Date.now()): boolean {
    const entry = this.hits.get(key);
    if (!entry || now - entry.start >= this.windowMs) {
      if (this.hits.size >= this.maxKeys) this.prune(now);
      this.hits.set(key, { start: now, count: 1 });
      return true;
    }
    entry.count++;
    return entry.count <= this.limit;
  }

  private prune(now: number) {
    for (const [k, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(k);
    // עדיין מלא (התקפה מהרבה כתובות): מתחילים מחדש ולא גדלים בלי סוף
    if (this.hits.size >= this.maxKeys) this.hits.clear();
  }
}

/** כתובת הלקוח מאחורי Vercel: הראשונה ב-x-forwarded-for. */
export function clientIp(headers: Headers): string {
  return headers.get('x-forwarded-for')?.split(',')[0]?.trim() || headers.get('x-real-ip') || 'unknown';
}
