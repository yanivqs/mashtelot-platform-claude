import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { resolveHost } from '@/lib/tenant-host';
import { isLegacyPagePath } from '@/lib/redirects';
import { botBlockingMode, isBlockedBot } from '@/lib/bot-block';
import { clientIp, guardCatalogQuery, RateLimiter } from '@/lib/crawl-guard';

// דומיין הבסיס של הפלטפורמה (ללא פרוטוקול). לדוגמה: mashtelot.net
const ROOT_DOMAIN = process.env.ROOT_DOMAIN || 'localhost:3000';

// דפי חנות לכל IP בדקה (ב-Production בלבד). אדם לא מגיע לזה; סורק אגרסיבי כן.
const STORE_RATE_LIMIT = 120;
const storeLimiter = new RateLimiter(STORE_RATE_LIMIT, 60_000);

/**
 * Proxy (לשעבר middleware — Next.js 16). רץ ב-Node.js runtime; הקוד אינו תלוי ב-Edge.
 */
export function proxy(request: NextRequest) {
  const url = request.nextUrl;
  const host = (request.headers.get('host') || '').toLowerCase();

  // בוטים וסורקים — 403 לפני כל עבודה (robots.txt עצמו נשאר פתוח, כדי שיקראו את האיסור)
  const blocking = botBlockingMode();
  if (blocking && url.pathname !== '/robots.txt' && isBlockedBot(request.headers.get('user-agent'), blocking)) {
    return new NextResponse('Forbidden', {
      status: 403,
      headers: { 'Content-Type': 'text/plain', 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' },
    });
  }

  // דילוג על נכסים סטטיים, נתיבי API ופורטל הניהול (משותף, לא תלוי-טננט)
  if (
    url.pathname.startsWith('/_next') ||
    url.pathname.startsWith('/api') ||
    url.pathname.startsWith('/admin') ||
    url.pathname === '/favicon.ico' ||
    // קבצים סטטיים — אבל דפים מאתרים ישנים (.html/.php…) ממשיכים לחנות, לטובת הפניות (§14.01)
    (url.pathname.includes('.') && !isLegacyPagePath(url.pathname))
  ) {
    return NextResponse.next();
  }

  const target = resolveHost(host, ROOT_DOMAIN);
  if (target.kind === 'none') return NextResponse.next();

  if (target.kind === 'root') {
    // הדומיין הראשי: רק דף הנחיתה והצהרת הנגישות. נתיב אחר (למשל /demo-nursery/catalog) היה מגיש את החנות
    // גם תחת הדומיין הראשי — תוכן כפול (C-P1-05, אפיון §14.04) — ולכן מוחזר 404.
    if (url.pathname === '/' || url.pathname === '/accessibility') return NextResponse.next();
    const notFound = url.clone();
    notFound.pathname = '/__no_tenant__';
    return NextResponse.rewrite(notFound);
  }

  const tenant = target.tenant;

  if (blocking) {
    // טעינה מוקדמת של קישורים (prefetch) אינה נספרת — דף אחד מייצר הרבה כאלה
    const prefetch = request.headers.get('next-router-prefetch') || request.headers.get('sec-purpose')?.includes('prefetch');
    if (!prefetch && !storeLimiter.allow(clientIp(request.headers))) {
      return new NextResponse('Too many requests', {
        status: 429,
        headers: { 'Content-Type': 'text/plain', 'Retry-After': '60', 'Cache-Control': 'no-store' },
      });
    }
  }

  // קטלוג: פרמטרים לא מוכרים/לא חוקיים מנוקים בהפניה — מספר הכתובות נשאר סופי
  if (url.pathname === '/catalog' && url.search) {
    const guard = guardCatalogQuery(url.searchParams);
    if (guard.action === 'redirect') {
      const clean = url.clone();
      clean.search = guard.search;
      return NextResponse.redirect(clean, 308);
    }
  }

  // שרשור מחדש לנתיב הפנימי של הטננט, שמירת ה-URL המקורי בדפדפן.
  // משכפלים את ה-URL המלא כדי לשמור על ה-query string (דפדוף, חיפוש, סינון)
  const rewritten = url.clone();
  rewritten.pathname = `/${encodeURIComponent(tenant)}${url.pathname}`;
  return NextResponse.rewrite(rewritten);
}

export const config = {
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico).*)'],
};
