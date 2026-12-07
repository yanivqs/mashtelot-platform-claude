/**
 * ניטור עומס ומכסות, עם התראה במייל לסופר-אדמין.
 *
 * רקע: בדצמבר 2026 סורק גרם לחריגה של פי 20 ממכסת התעבורה של Supabase, וזה התגלה רק כשהגיעה
 * הודעת החריגה. כאן משימת רקע (job "health") שבודקת בכל ריצה:
 *  - קצב שאילתות ושורות שהמסד החזיר מאז הריצה הקודמת (pg_stat_statements), מנורמל ליום.
 *    שורות שהוחזרו הן המדד הקרוב ביותר לתעבורה (Egress) שיש בתוך המסד.
 *  - גודל המסד וגודל האחסון מול מכסות התוכנית.
 *  - משימות רקע שנכשלו ב-24 השעות האחרונות.
 * כל ריצה נשמרת ב-job_runs (ה-result הוא תמונת המצב), וההשוואה היא מול הריצה המוצלחת הקודמת.
 * אותה התראה לא נשלחת שוב לפני שחלף זמן ההשתקה שלה, כדי לא להציף את תיבת הדואר.
 *
 * הספים ניתנים לשינוי במשתני סביבה (HEALTH_*); ברירות המחדל מתאימות לתוכנית החינמית של Supabase.
 */
import type { PrismaClient } from '@prisma/client';

const HOUR = 60 * 60_000;

export interface HealthSnapshot {
  calls: number | null;
  rows: number | null;
  /** מתי אופסה הסטטיסטיקה; שינוי = אי אפשר לחשב הפרש */
  statsReset: string | null;
  dbMb: number;
  storageMb: number;
  failedJobs: number;
}

export interface HealthThresholds {
  rowsPerDay: number;
  callsPerDay: number;
  dbMb: number;
  storageMb: number;
}

export type AlertKey = 'rows' | 'calls' | 'db' | 'storage' | 'jobs';

export interface HealthAlert {
  key: AlertKey;
  message: string;
}

/** כמה זמן לא חוזרים על אותה התראה: עומס — 6 שעות; מכסות אחסון — שבוע */
export const ALERT_SILENCE_MS: Record<AlertKey, number> = {
  rows: 6 * HOUR,
  calls: 6 * HOUR,
  jobs: 12 * HOUR,
  db: 7 * 24 * HOUR,
  storage: 7 * 24 * HOUR,
};

export function thresholdsFromEnv(env: Record<string, string | undefined> = process.env): HealthThresholds {
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    // תעבורה רגילה של חנויות: מאות אלפי שורות ביום. בזמן התקלה: ~150 מיליון.
    rowsPerDay: num(env.HEALTH_MAX_ROWS_PER_DAY, 5_000_000),
    callsPerDay: num(env.HEALTH_MAX_QUERIES_PER_DAY, 500_000),
    // Supabase חינמי: מסד 500MB, אחסון 1GB. ב-Pro: 8GB / 100GB.
    dbMb: num(env.HEALTH_MAX_DB_MB, 400),
    storageMb: num(env.HEALTH_MAX_STORAGE_MB, 800),
  };
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

/** טהור: משווה לתמונת המצב הקודמת ומחזיר קצבים והתראות. */
export function evaluateHealth(
  prev: { at: Date; snapshot: HealthSnapshot } | null,
  cur: HealthSnapshot,
  now: Date,
  t: HealthThresholds,
): { rowsPerDay: number | null; callsPerDay: number | null; alerts: HealthAlert[] } {
  let rowsPerDay: number | null = null;
  let callsPerDay: number | null = null;
  const hours = prev ? (now.getTime() - prev.at.getTime()) / HOUR : 0;
  const p = prev?.snapshot;
  if (
    p &&
    hours >= 0.25 &&
    p.statsReset === cur.statsReset &&
    p.rows !== null &&
    cur.rows !== null &&
    p.calls !== null &&
    cur.calls !== null &&
    cur.rows >= p.rows &&
    cur.calls >= p.calls
  ) {
    rowsPerDay = ((cur.rows - p.rows) / hours) * 24;
    callsPerDay = ((cur.calls - p.calls) / hours) * 24;
  }

  const alerts: HealthAlert[] = [];
  if (rowsPerDay !== null && rowsPerDay > t.rowsPerDay) {
    alerts.push({
      key: 'rows',
      message: `המסד מחזיר כ-${fmt(rowsPerDay)} שורות ביום (סף: ${fmt(t.rowsPerDay)}). זה דפוס של סורק או תהליך שמושך נתונים בלולאה, ועלול לחרוג ממכסת התעבורה של Supabase.`,
    });
  }
  if (callsPerDay !== null && callsPerDay > t.callsPerDay) {
    alerts.push({ key: 'calls', message: `כ-${fmt(callsPerDay)} שאילתות למסד ביום (סף: ${fmt(t.callsPerDay)}).` });
  }
  if (cur.dbMb > t.dbMb) alerts.push({ key: 'db', message: `גודל המסד ${fmt(cur.dbMb)}MB (סף: ${fmt(t.dbMb)}MB).` });
  if (cur.storageMb > t.storageMb) {
    alerts.push({ key: 'storage', message: `נפח הקבצים באחסון ${fmt(cur.storageMb)}MB (סף: ${fmt(t.storageMb)}MB).` });
  }
  if (cur.failedJobs > 0) alerts.push({ key: 'jobs', message: `${cur.failedJobs} ריצות של משימות רקע נכשלו ב-24 השעות האחרונות.` });
  return { rowsPerDay, callsPerDay, alerts };
}

/** טהור: אילו התראות עדיין מושתקות, לפי מתי נשלחה כל אחת לאחרונה. */
export function alertsToSend(alerts: HealthAlert[], lastSent: Partial<Record<AlertKey, Date>>, now: Date): HealthAlert[] {
  return alerts.filter((a) => {
    const last = lastSent[a.key];
    return !last || now.getTime() - last.getTime() >= ALERT_SILENCE_MS[a.key];
  });
}

async function takeSnapshot(db: PrismaClient, now: Date): Promise<HealthSnapshot> {
  let calls: number | null = null;
  let rows: number | null = null;
  let statsReset: string | null = null;
  try {
    // רק המסד של האפליקציה; בלי pg_stat_statements (פיתוח מקומי) — אין מדידת קצב
    const [s] = await db.$queryRawUnsafe<{ calls: bigint | null; rows: bigint | null }[]>(
      `select sum(calls)::bigint calls, sum(rows)::bigint rows from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database())`,
    );
    calls = s?.calls == null ? null : Number(s.calls);
    rows = s?.rows == null ? null : Number(s.rows);
    const [r] = await db.$queryRawUnsafe<{ reset: Date | null }[]>(`select stats_reset reset from pg_stat_statements_info`);
    statsReset = r?.reset ? r.reset.toISOString() : null;
  } catch {
    // ההרחבה לא מותקנת
  }

  const [size] = await db.$queryRawUnsafe<{ mb: number }[]>(`select pg_database_size(current_database()) / 1048576.0 as mb`);
  let storageMb = 0;
  try {
    const [st] = await db.$queryRawUnsafe<{ mb: number | null }[]>(
      `select coalesce(sum((metadata->>'size')::bigint), 0) / 1048576.0 as mb from storage.objects`,
    );
    storageMb = Number(st?.mb ?? 0);
  } catch {
    // אין סכמת storage (פיתוח מקומי)
  }
  const failedJobs = await db.jobRun.count({ where: { status: 'FAILED', startedAt: { gte: new Date(now.getTime() - 24 * HOUR) } } });
  return { calls, rows, statsReset, dbMb: Number(size?.mb ?? 0), storageMb, failedJobs };
}

export interface HealthResult {
  snapshot: HealthSnapshot;
  rowsPerDay: number | null;
  callsPerDay: number | null;
  alerts: AlertKey[];
  /** התראות שנשלחו במייל בריצה הזו */
  emailed: AlertKey[];
}

type SendFn = (input: { to: string[]; subject: string; html: string }) => Promise<{ ok: boolean }>;

/** הנמענים: ALERT_EMAILS (מופרד בפסיקים), ואם אין — כל הסופר-אדמינים הפעילים. */
async function recipients(db: PrismaClient): Promise<string[]> {
  const fromEnv = (process.env.ALERT_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (fromEnv.length) return fromEnv;
  const admins = await db.user.findMany({ where: { role: 'SUPER_ADMIN', disabledAt: null }, select: { email: true } });
  return admins.map((a) => a.email);
}

function alertHtml(alerts: HealthAlert[], r: Omit<HealthResult, 'emailed' | 'alerts'>): string {
  const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
  const items = alerts.map((a) => `<li style="margin-bottom:8px">${esc(a.message)}</li>`).join('');
  const s = r.snapshot;
  return `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6">
<h2 style="color:#b91c1c">התראת מערכת — משתלות מ.נט</h2>
<ul>${items}</ul>
<p style="color:#555;font-size:13px">מצב נוכחי: מסד ${fmt(s.dbMb)}MB · אחסון ${fmt(s.storageMb)}MB${
    r.rowsPerDay !== null ? ` · ${fmt(r.rowsPerDay)} שורות ליום · ${fmt(r.callsPerDay ?? 0)} שאילתות ליום` : ''
  }</p>
<p style="font-size:13px">מה לבדוק: לוח השימוש ב-Supabase (Usage → Egress), יומני Vercel (Logs) לכתובות IP או User-Agent חוזרים, ומסך "מיילים ומערכת" בניהול.</p>
</div>`;
}

/** משימת הרקע: תמונת מצב, השוואה, ומייל אם צריך. */
export async function healthJob(db: PrismaClient, send: SendFn, now = new Date(), t = thresholdsFromEnv()): Promise<HealthResult> {
  const snapshot = await takeSnapshot(db, now);

  const recent = await db.jobRun.findMany({
    where: { name: 'health', status: 'SUCCEEDED', startedAt: { gte: new Date(now.getTime() - 7 * 24 * HOUR) } },
    orderBy: { startedAt: 'desc' },
    select: { startedAt: true, result: true },
  });
  const prevRun = recent.find((r) => (r.result as HealthResult | null)?.snapshot);
  const prev = prevRun ? { at: prevRun.startedAt, snapshot: (prevRun.result as unknown as HealthResult).snapshot } : null;

  const { rowsPerDay, callsPerDay, alerts } = evaluateHealth(prev, snapshot, now, t);

  const lastSent: Partial<Record<AlertKey, Date>> = {};
  for (const r of recent) {
    for (const key of (r.result as HealthResult | null)?.emailed ?? []) lastSent[key] ??= r.startedAt;
  }
  const toSend = alertsToSend(alerts, lastSent, now);

  let emailed: AlertKey[] = [];
  if (toSend.length) {
    const to = await recipients(db);
    if (to.length) {
      const res = await send({
        to,
        subject: `⚠️ התראת מערכת: ${toSend.length === 1 ? toSend[0]!.message.slice(0, 60) : `${toSend.length} התראות`}`,
        html: alertHtml(toSend, { snapshot, rowsPerDay, callsPerDay }),
      });
      if (res.ok) emailed = toSend.map((a) => a.key);
    }
  }

  return { snapshot, rowsPerDay, callsPerDay, alerts: alerts.map((a) => a.key), emailed };
}
