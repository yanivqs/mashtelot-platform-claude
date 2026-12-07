/**
 * המרת תמונות קיימות ב-bucket "uploads" ל-WEBP, 1600px לכל היותר, לחיסכון בתעבורה.
 *
 * הקובץ נשמר באותו נתיב בדיוק (גם אם הסיומת .jpg/.png), עם Content-Type של image/webp.
 * כך אין צורך לעדכן אף כתובת במסד. דפדפנים מציגים לפי ה-Content-Type ולא לפי הסיומת.
 * קובץ מוחלף רק אם ההמרה חוסכת לפחות 25%.
 * לפני כל החלפה נשמר עותק של המקור בתיקיית גיבוי מקומית, ואפשר לשחזר ממנו עם --restore.
 *
 * הרצה:
 *   npx tsx scripts/ops/convert-images-webp.ts                    # רשימה וסיכום בלבד, בלי הורדות
 *   npx tsx scripts/ops/convert-images-webp.ts --sample=40        # ממיר 40 תמונות בזיכרון ומודד חיסכון, בלי להעלות
 *   npx tsx scripts/ops/convert-images-webp.ts --apply --confirm-production=webp [--limit=200]
 *   npx tsx scripts/ops/convert-images-webp.ts --restore=<תיקיית גיבוי> --confirm-production=webp
 */
import { mkdir, readFile, writeFile } from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { PrismaClient } from '@prisma/client';
import { requireTargetConfirmation, sleep, storageConfig } from './storage';

const BUCKET = 'uploads';
const MAX_SIDE = 1600;
const MIN_BYTES = 120 * 1024;
const MIN_SAVING = 0.25;

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const apply = args.includes('--apply');
const sample = Number(flag('sample') ?? 0);
const limit = Number(flag('limit') ?? 0);
const restoreDir = flag('restore');

interface Obj {
  name: string;
  mime: string;
  size: number;
}

async function convert(bytes: Buffer): Promise<Buffer> {
  return sharp(bytes, { failOn: 'none' })
    .rotate() // לפי EXIF, לפני שהמטא-דאטה נמחק
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();
}

async function download(name: string): Promise<Buffer> {
  const { baseUrl, key } = storageConfig();
  const res = await fetch(`${baseUrl}/storage/v1/object/${BUCKET}/${encodeURI(name)}`, {
    headers: { Authorization: `Bearer ${key}`, apikey: key },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`הורדה נכשלה ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function upload(name: string, bytes: Buffer, type: string): Promise<void> {
  const { baseUrl, key } = storageConfig();
  const res = await fetch(`${baseUrl}/storage/v1/object/${BUCKET}/${encodeURI(name)}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${key}`, apikey: key, 'Content-Type': type, 'Cache-Control': 'max-age=31536000', 'x-upsert': 'true' },
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`העלאה נכשלה ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

const kb = (n: number) => `${Math.round(n / 1024).toLocaleString('en-US')}KB`;
const mb = (n: number) => `${(n / 1048576).toFixed(1)}MB`;

async function restore(dir: string) {
  requireTargetConfirmation(args, 'webp');
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Array<{
    name: string;
    mime: string;
    file: string;
  }>;
  for (const m of manifest) {
    await upload(m.name, await readFile(path.join(dir, m.file)), m.mime);
    console.log('שוחזר', m.name);
  }
  console.log(`שוחזרו ${manifest.length} קבצים.`);
}

async function main() {
  if (restoreDir) return restore(restoreDir);
  const db = new PrismaClient();
  try {
    const target = apply ? requireTargetConfirmation(args, 'webp') : null;
    const objects = (
      await db.$queryRawUnsafe<{ name: string; mime: string; size: bigint }[]>(
        `select name, metadata->>'mimetype' mime, (metadata->>'size')::bigint size from storage.objects
         where bucket_id = $1 and metadata->>'mimetype' in ('image/jpeg','image/png','image/webp') and (metadata->>'size')::bigint >= $2
         order by (metadata->>'size')::bigint desc`,
        BUCKET,
        MIN_BYTES,
      )
    ).map((o): Obj => ({ name: o.name, mime: o.mime, size: Number(o.size) }));

    const total = objects.reduce((s, o) => s + o.size, 0);
    console.log(`מועמדים: ${objects.length} תמונות מעל ${kb(MIN_BYTES)}, יחד ${mb(total)}`);

    if (!apply && !sample) {
      console.log('הרצת ניסיון. --sample=N למדידת חיסכון, --apply להמרה בפועל.');
      return;
    }

    const work = sample
      ? objects.filter((_, i) => i % Math.max(1, Math.floor(objects.length / sample)) === 0).slice(0, sample)
      : limit
        ? objects.slice(0, limit)
        : objects;
    const backupDir = path.resolve('backups', `images-webp-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`);
    const manifest: Array<{ name: string; mime: string; file: string }> = [];
    if (apply) {
      await mkdir(backupDir, { recursive: true });
      console.log(`יעד: ${target?.label} · גיבוי: ${backupDir}`);
    }

    let before = 0;
    let after = 0;
    let replaced = 0;
    let failed = 0;
    for (const [i, o] of work.entries()) {
      try {
        const original = await download(o.name);
        const webp = await convert(original);
        const saving = 1 - webp.length / original.length;
        const worth = saving >= MIN_SAVING;
        before += original.length;
        after += worth ? webp.length : original.length;
        if (apply && worth) {
          const file = `${manifest.length}${path.extname(o.name) || '.bin'}`;
          await writeFile(path.join(backupDir, file), original);
          manifest.push({ name: o.name, mime: o.mime, file });
          await writeFile(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 1));
          await upload(o.name, webp, 'image/webp');
          replaced++;
          await sleep(150);
        }
        console.log(
          `${i + 1}/${work.length} ${o.name}: ${kb(original.length)} → ${kb(webp.length)} (${Math.round(saving * 100)}%)${worth ? '' : ' — נשאר'}`,
        );
      } catch (e) {
        failed++;
        console.error(`${i + 1}/${work.length} ${o.name}: ${e instanceof Error ? e.message : e}`);
      }
    }
    console.log(
      `\nלפני ${mb(before)} → אחרי ${mb(after)} (חיסכון ${before ? Math.round((1 - after / before) * 100) : 0}%) · הוחלפו ${replaced} · נכשלו ${failed}`,
    );
    if (sample && objects.length > work.length && before) {
      console.log(`הערכה לכל ${objects.length} התמונות: ${mb(total)} → כ-${mb(total * (after / before))}`);
    }
    if (apply) console.log(`לשחזור: npx tsx scripts/ops/convert-images-webp.ts --restore=${backupDir} --confirm-production=webp`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
