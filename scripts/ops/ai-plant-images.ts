/**
 * סוכן תמונות AI לצמחי המאגר הבוטני.
 *
 * לכל צמח, שלושה שלבים:
 *  1. פרומט: מודל טקסט הופך את הנתונים הבוטניים (עברית) לתיאור חזותי מדויק באנגלית:
 *     צורת עלה, סידור, צבעים, פריחה, מבנה הצמח.
 *  2. יצירה: מודל התמונה מייצר צילום בתבנית הקבועה (רקע ניטרלי, תאורה רכה, ללא עציץ).
 *     התוצאה נשמרת כ-WEBP של 800px.
 *  3. בקרת איכות: מודל ראייה בודק את התמונה מול הנתונים הבוטניים. אם יש פגם, יוצר מחדש
 *     עם תיקון (עד 3 ניסיונות). צמח שלא עבר — מסומן "לבדיקה ידנית".
 *
 * התמונות הקיימות אינן משמשות בשום שלב: חלקן מוגנות בזכויות יוצרים.
 * הכל נשמר מקומית (state.json + תיקיית images). הרצה חוזרת ממשיכה מאיפה שעצרה.
 * הסקריפט קורא מהמסד בלבד; העלאה לאתר היא שלב נפרד שדורש אישור.
 *
 * הרצה (מתיקיית nursery-platform):
 *   npx tsx scripts/ops/ai-plant-images.ts --out=../ai-images-run [--limit=50] [--ids=uuid,uuid] [--concurrency=4] [--needs-update]
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'fs';
import path from 'path';
import sharp from 'sharp';
import { PrismaClient } from '@prisma/client';

const TEXT_MODEL = 'gpt-6.2-sol';
const IMAGE_MODEL = 'gpt-image-2.6-sunburst';
const OUTPUT_SIDE = 800;
const MAX_ATTEMPTS = 3;

/** התבנית הקבועה — זהה לכל הצמחים (אושרה בפיילוט, דצמבר 2026) */
const STYLE =
  'Photorealistic botanical product photograph. Close-up of a healthy specimen, framed to show the true leaf shape, leaf arrangement, flower structure and growth habit. Soft diffused natural daylight from the upper left, gentle shadow. Plain seamless warm neutral grey-beige studio background (#E6E1D8), no gradient patterns. Sharp focus on leaves and flowers, subtle shallow depth of field. Botanically accurate, true-to-life colors, no artistic stylization, no color grading. No pot, no soil visible, no text, no labels, no watermark, no hands, no insects. Square 1:1 composition, subject centered and filling about 80% of the frame.';

const args = process.argv.slice(2);
const flag = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const OUT = path.resolve(flag('out') ?? '../ai-images-run');
const LIMIT = Number(flag('limit') ?? 0);
const IDS = flag('ids')?.split(',');
/** רק צמחים שהתמונה שלהם הועתקה מאתר חיצוני (סלונר/מלצר) — עדיפות לזכויות יוצרים */
const NEEDS_UPDATE = process.argv.includes('--needs-update');
const CONCURRENCY = Number(flag('concurrency') ?? 4);

for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
  const m = line.match(/^OPENAI_API_KEY\s*=\s*"?([^"]*)"?\s*$/);
  if (m) process.env.OPENAI_API_KEY = m[1];
}
const KEY = process.env.OPENAI_API_KEY;
if (!KEY) throw new Error('OPENAI_API_KEY חסר ב-.env');

type Status = 'ok' | 'review' | 'error';
interface Entry {
  hebrewName: string;
  latinName: string | null;
  subject?: string;
  knownSpecies?: boolean;
  attempts: Array<{ prompt: string; pass?: boolean; score?: number; issues?: string; error?: string }>;
  status?: Status;
  kb?: number;
}

const STATE_FILE = path.join(OUT, 'state.json');
mkdirSync(path.join(OUT, 'images'), { recursive: true });
const state: Record<string, Entry> = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
let dirty = false;
function save() {
  if (!dirty) return;
  writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state, null, 1));
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
  dirty = false;
}
setInterval(save, 5_000).unref();

/** נגמר הקרדיט בחשבון OpenAI — אין טעם להמשיך (כל צמח שנשאר ייכשל) */
let outOfCredits = false;

async function openai(pathname: string, body: unknown, timeoutMs = 240_000): Promise<any> {
  if (outOfCredits) throw new Error('אין קרדיט ב-OpenAI');
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`https://api.openai.com/v1/${pathname}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await res.json().catch(() => ({}));
    if (res.ok) return j;
    if (j?.error?.code === 'insufficient_quota' || /no credits remaining|exceeded your current quota/i.test(String(j?.error?.message))) {
      outOfCredits = true;
      throw new Error(`${pathname}: אין קרדיט ב-OpenAI`);
    }
    // עומס/מכסה זמנית — המתנה וניסיון חוזר
    if ((res.status === 429 || res.status >= 500) && attempt < 6) {
      await new Promise((r) => setTimeout(r, 5_000 * attempt));
      continue;
    }
    throw new Error(`${pathname} ${res.status}: ${JSON.stringify(j).slice(0, 300)}`);
  }
}

async function chatJson(messages: unknown[]): Promise<any> {
  const j = await openai('chat/completions', { model: TEXT_MODEL, messages, response_format: { type: 'json_object' } }, 120_000);
  return JSON.parse(j.choices[0].message.content);
}

type PlantRow = Awaited<ReturnType<typeof loadPlants>>[number];

function botanicalFacts(p: PlantRow): string {
  const f: Array<[string, string | null]> = [
    ['Hebrew name', p.hebrewName],
    ['Latin name', p.latinName],
    ['Family', p.family],
    ['Plant type', p.plantType],
    ['Description', p.description],
    ['Foliage', p.foliage],
    ['Evergreen / deciduous', p.evergreen],
    ['Flowering', p.flowering],
    ['Flowering season', p.floweringSeason],
    ['Flower color', p.flowerColor],
    ['Height', p.height],
    ['Uniqueness', p.uniqueness],
    ['Notes', p.notes],
  ];
  return f
    .filter(([, v]) => v && v.trim())
    .map(([k, v]) => `${k}: ${v!.replace(/\s+/g, ' ').trim().slice(0, 600)}`)
    .join('\n');
}

const SUBJECT_SYSTEM = `You are a botanist writing image-generation prompts for a plant-nursery catalog.
Given botanical data (often in Hebrew), write ONE English paragraph (60-110 words) describing exactly what a photo of a typical healthy nursery-size specimen of this exact species/cultivar looks like:
leaf shape, size, margin, texture and arrangement; exact foliage and stem colors (including variegation); flower shape, size, structure and exact colors if it flowers in the photo; fruit if characteristic; overall growth habit.
Rely on your botanical knowledge of the Latin name first, and use the Hebrew data to confirm cultivar-specific traits (e.g. variegation, flower color).
If the Latin name is misspelled, use the correct species. Do not mention background, lighting, pots or camera — only the plant.
Return JSON: {"subject": string, "knownSpecies": boolean}. knownSpecies=false if you are not confident what this species looks like.`;

async function buildSubject(p: PlantRow): Promise<{ subject: string; knownSpecies: boolean }> {
  const r = await chatJson([
    { role: 'system', content: SUBJECT_SYSTEM },
    { role: 'user', content: botanicalFacts(p) },
  ]);
  return { subject: String(r.subject ?? ''), knownSpecies: r.knownSpecies !== false };
}

const QA_SYSTEM = `You are a strict botanist reviewing an AI-generated catalog photo of a specific plant.
Check: is it recognizably this species/cultivar? Are leaf shape, arrangement and color correct? Are flower shape and color correct (if shown)? Is the growth habit right?
Also check the style template: plain neutral grey-beige background, no pot, no text/watermark, no extra objects, plant centered.
Return JSON: {"score": 1-10, "pass": boolean, "issues": string}. pass=true only if score >= 7 and nothing botanically misleading.
"issues" must be short concrete corrections in English that can be appended to the prompt (empty if none).`;

async function review(p: PlantRow, subject: string, image: Buffer): Promise<{ pass: boolean; score: number; issues: string }> {
  const small = await sharp(image).resize(512, 512).jpeg({ quality: 80 }).toBuffer();
  const r = await chatJson([
    { role: 'system', content: QA_SYSTEM },
    {
      role: 'user',
      content: [
        { type: 'text', text: `Botanical data:\n${botanicalFacts(p)}\n\nIntended description:\n${subject}` },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${small.toString('base64')}` } },
      ],
    },
  ]);
  return { pass: Boolean(r.pass), score: Number(r.score ?? 0), issues: String(r.issues ?? '') };
}

async function generate(prompt: string): Promise<Buffer> {
  const j = await openai('images/generations', { model: IMAGE_MODEL, prompt, size: '1024x1024', quality: 'high', n: 1 });
  return Buffer.from(j.data[0].b64_json, 'base64');
}

async function processPlant(p: PlantRow): Promise<void> {
  const e: Entry = (state[p.id] ??= { hebrewName: p.hebrewName, latinName: p.latinName, attempts: [] });
  if (e.status === 'ok' || e.status === 'review') return;
  try {
    if (!e.subject) {
      Object.assign(e, await buildSubject(p));
      dirty = true;
    }
    let best: { buf: Buffer; score: number } | null = null;
    let corrections = e.attempts.map((a) => a.issues).filter(Boolean).at(-1) ?? '';
    while (e.attempts.length < MAX_ATTEMPTS) {
      const prompt = `${STYLE}\n\nSubject: ${e.subject}${corrections ? `\n\nImportant corrections: ${corrections}` : ''}`;
      const attempt: Entry['attempts'][number] = { prompt };
      e.attempts.push(attempt);
      try {
        const raw = await generate(prompt);
        const qa = await review(p, e.subject!, raw);
        Object.assign(attempt, qa);
        if (!best || qa.score > best.score) best = { buf: raw, score: qa.score };
        corrections = qa.issues;
        dirty = true;
        if (qa.pass) break;
      } catch (err) {
        attempt.error = String(err instanceof Error ? err.message : err).slice(0, 300);
        dirty = true;
      }
    }
    if (!best) {
      e.status = 'error';
      return;
    }
    const webp = await sharp(best.buf).resize(OUTPUT_SIDE, OUTPUT_SIDE, { fit: 'inside' }).webp({ quality: 80 }).toBuffer();
    writeFileSync(path.join(OUT, 'images', `${p.id}.webp`), webp);
    e.kb = Math.round(webp.length / 1024);
    const passed = e.attempts.some((a) => a.pass);
    e.status = passed && e.knownSpecies !== false ? 'ok' : 'review';
    dirty = true;
  } catch (err) {
    e.status = 'error';
    e.attempts.push({ prompt: '', error: String(err instanceof Error ? err.message : err).slice(0, 300) });
    dirty = true;
  }
}

async function loadPlants(db: PrismaClient) {
  return db.plant.findMany({
    where: { ownerNurseryId: null, ...(IDS ? { id: { in: IDS } } : {}), ...(NEEDS_UPDATE ? { imageNeedsUpdate: true } : {}) },
    select: {
      id: true,
      hebrewName: true,
      latinName: true,
      family: true,
      plantType: true,
      description: true,
      foliage: true,
      evergreen: true,
      flowering: true,
      floweringSeason: true,
      flowerColor: true,
      height: true,
      uniqueness: true,
      notes: true,
    },
    orderBy: { plantId: 'asc' },
  });
}

async function main() {
  const db = new PrismaClient();
  let plants: PlantRow[];
  try {
    plants = await loadPlants(db);
  } finally {
    await db.$disconnect();
  }
  // ריצה חוזרת: מה שהסתיים ב-error מקבל ניסיון נוסף
  for (const p of plants) if (state[p.id]?.status === 'error') state[p.id] = { hebrewName: p.hebrewName, latinName: p.latinName, attempts: [] };
  const todo = plants.filter((p) => !['ok', 'review'].includes(state[p.id]?.status ?? ''));
  const work = LIMIT ? todo.slice(0, LIMIT) : todo;
  console.log(`צמחים במאגר: ${plants.length} · ממתינים: ${todo.length} · בריצה הזו: ${work.length}`);

  let done = 0;
  const queue = [...work];
  const started = Date.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length && !outOfCredits) {
        const p = queue.shift()!;
        await processPlant(p);
        done++;
        const e = state[p.id];
        const mins = (Date.now() - started) / 60_000;
        const eta = Math.round((mins / done) * (work.length - done));
        console.log(
          `${done}/${work.length} ${e.status === 'ok' ? '✓' : e.status === 'review' ? '?' : '✗'} ${p.hebrewName} (${p.latinName ?? '-'}) ניסיונות ${e.attempts.length}${e.kb ? ` · ${e.kb}KB` : ''} · נותרו ~${eta} דק'`,
        );
      }
    }),
  );
  dirty = true;
  save();
  const all = Object.values(state);
  const count = (s: Status) => all.filter((e) => e.status === s).length;
  const images = all.reduce((n, e) => n + e.attempts.filter((a) => !a.error).length, 0);
  if (outOfCredits) console.log('\n⛔ הריצה נעצרה: נגמר הקרדיט בחשבון OpenAI. אחרי טעינה, אותה פקודה ממשיכה מאיפה שעצרה.');
  console.log(`\nסה"כ: ${count('ok')} תקינים · ${count('review')} לבדיקה ידנית · ${count('error')} נכשלו · ${images} תמונות נוצרו בסך הכל`);
}

main().catch((e) => {
  save();
  console.error(e);
  process.exit(1);
});
