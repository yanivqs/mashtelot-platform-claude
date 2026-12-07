/**
 * חסימת בוטים וסורקים עד שהאתר נפתח למנועי חיפוש.
 *
 * robots.txt כבר אוסר סריקה, אבל סורקים רבים מתעלמים ממנו — בדצמבר 2026 בוט שסרק את צירופי
 * הסינון בקטלוג יצר עשרות GB תעבורת מסד ביום. לכן ה-Proxy מחזיר 403 לכל User-Agent של בוט.
 *
 * פעיל ב-Production בלבד. מנועי החיפוש חסומים כל עוד ALLOW_SEARCH_ENGINES אינו '1' (אותו מתג של
 * robots.txt); ביום העלייה, עם ALLOW_SEARCH_ENGINES=1, הם נפתחים — וכלי סריקה ובוטי AI נשארים חסומים.
 */

/** תצוגה מקדימה של קישור בצ'אט — בקשה בודדת, שימושית כשמשתפים קישור לחנות */
const LINK_PREVIEW = /whatsapp|telegrambot|facebookexternalhit|slackbot|discordbot|twitterbot|linkedinbot|skypeuripreview/i;

/** מנועי חיפוש — מותרים רק אחרי העלייה */
const SEARCH_ENGINE = /googlebot|google-inspectiontool|bingbot|duckduckbot|yandex|applebot|baiduspider/i;

/** בוטים, סורקים, כלי AI וספריות HTTP */
const BOT =
  /bot\b|bot\/|crawl|spider|slurp|scrap|archiver|headless|phantomjs|python-|python\/|curl\/|wget|go-http-client|okhttp|java\/|libwww|httpclient|axios|node-fetch|undici|scrapy|ahrefs|semrush|mj12|dotbot|petalbot|bytespider|gptbot|chatgpt|oai-searchbot|claudebot|claude-web|anthropic|perplexity|ccbot|amazonbot|meta-externalagent|diffbot|dataforseo|seznam|blexbot|serpstat|zoominfo/i;

export function isBlockedBot(userAgent: string | null, opts: { allowSearchEngines: boolean }): boolean {
  const ua = (userAgent ?? '').trim();
  // בלי User-Agent — לא דפדפן
  if (!ua) return true;
  if (LINK_PREVIEW.test(ua)) return false;
  if (SEARCH_ENGINE.test(ua)) return !opts.allowSearchEngines;
  return BOT.test(ua);
}

/** החסימה בסביבה הנוכחית: null = כבויה (פיתוח, Preview, בדיקות) */
export function botBlockingMode(env: Record<string, string | undefined> = process.env): { allowSearchEngines: boolean } | null {
  if (env.VERCEL_ENV !== 'production') return null;
  return { allowSearchEngines: env.ALLOW_SEARCH_ENGINES === '1' };
}
