/**
 * העלאת תמונות ה-AI שהסוכן יצר (scripts/ops/ai-plant-images.ts) לאחסון, והחלפת תמונת הצמח בקטלוג המרכזי.
 *
 * מה נעשה לכל צמח במצב "ok" ב-state.json:
 *  1. העלאה ל-uploads/catalog/ai/<plantId>.webp (upsert — הרצה חוזרת בטוחה).
 *  2. בטרנזקציה אחת:
 *     - catalog_revisions: כל גרסה של הצמח עם הכתובת הישנה (או בלי תמונה) מקבלת את הכתובת החדשה. כך החנויות,
 *       שמציגות את הגרסה הנעוצה, מציגות מיד את התמונה החדשה, וה-trigger לא יוצר גרסה חדשה ("עדכון ממתין").
 *       זו החלפה מכוונת: התמונות הישנות הועתקו מאתרים חיצוניים (זכויות יוצרים), כמו ב-migrate-catalog-images.
 *     - nursery_products.catalog_overrides: משתלה ששמרה מקומית את התמונה הישנה — מקבלת את החדשה.
 *     - plants: image_url חדש, image_needs_update=false.
 *  תמונה שהמשתלה העלתה בעצמה (custom_image_url) לא נגעת.
 *  3. רישום ב-manifest מקומי (backups/ai-images-<ts>/manifest.json) לשחזור.
 *
 * דפי החנות שמורים במטמון עד שעה; התמונה החדשה תופיע בכל החנויות תוך שעה לכל היותר.
 *
 *   npx tsx scripts/ops/apply-ai-images.ts --run=../ai-images-run                       # dry-run: רק סיכום
 *   npx tsx scripts/ops/apply-ai-images.ts --run=../ai-images-run --apply --confirm-production=ai-images [--limit=N]
 *   npx tsx scripts/ops/apply-ai-images.ts --restore=backups/ai-images-<ts> --confirm-production=ai-images
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import { AI_IMAGE_STORAGE_DIR, isAiImage } from '../../lib/ai-image';
import { requireTargetConfirmation, uploadToStorage } from './storage';

if (existsSync('.env')) process.loadEnvFile('.env');

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const RUN = path.resolve(flag('run') ?? '../ai-images-run');
const APPLY = args.includes('--apply');
const LIMIT = Number(flag('limit') ?? 0);
const RESTORE = flag('restore');

interface ManifestRow {
  id: string;
  hebrewName: string;
  oldUrl: string | null;
  oldNeedsUpdate: boolean;
  newUrl: string;
}

/** מחליף כתובת תמונה בגרסאות הקטלוג ובהחרגות המקומיות, ואז בצמח עצמו */
async function swap(db: PrismaClient, id: string, from: string | null, to: string, needsUpdate: boolean) {
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`
      UPDATE catalog_revisions SET data = jsonb_set(data, '{imageUrl}', to_jsonb(${to}::text))
      WHERE plant_id = ${id} AND (data->>'imageUrl' = ${from} OR (${from}::text IS NULL AND data->>'imageUrl' IS NULL))`;
    if (from) {
      await tx.$executeRaw`
        UPDATE nursery_products SET catalog_overrides = jsonb_set(catalog_overrides, '{imageUrl}', to_jsonb(${to}::text))
        WHERE plant_id = ${id} AND catalog_overrides->>'imageUrl' = ${from}`;
    }
    await tx.plant.update({ where: { id }, data: { imageUrl: to, imageNeedsUpdate: needsUpdate } });
  });
}

async function restore(db: PrismaClient, dir: string) {
  const rows: ManifestRow[] = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  let n = 0;
  for (const r of rows) {
    const cur = await db.plant.findUnique({ where: { id: r.id }, select: { imageUrl: true } });
    if (cur?.imageUrl !== r.newUrl) {
      console.log(`דילוג — התמונה שונתה מאז: ${r.hebrewName}`);
      continue;
    }
    // שחזור לכתובת הישנה; צמח שלא הייתה לו תמונה חוזר ל-NULL
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`
        UPDATE catalog_revisions SET data = jsonb_set(data, '{imageUrl}', to_jsonb(${r.oldUrl}::text))
        WHERE plant_id = ${r.id} AND data->>'imageUrl' = ${r.newUrl}`;
      if (r.oldUrl) {
        await tx.$executeRaw`
          UPDATE nursery_products SET catalog_overrides = jsonb_set(catalog_overrides, '{imageUrl}', to_jsonb(${r.oldUrl}::text))
          WHERE plant_id = ${r.id} AND catalog_overrides->>'imageUrl' = ${r.newUrl}`;
      }
      await tx.plant.update({ where: { id: r.id }, data: { imageUrl: r.oldUrl, imageNeedsUpdate: r.oldNeedsUpdate } });
    });
    n++;
  }
  console.log(`שוחזרו ${n} מתוך ${rows.length}`);
}

async function main() {
  const target = requireTargetConfirmation(args, 'ai-images');
  const db = new PrismaClient();
  try {
    if (RESTORE) return await restore(db, path.resolve(RESTORE));

    const state: Record<string, { status?: string; hebrewName: string }> = JSON.parse(readFileSync(path.join(RUN, 'state.json'), 'utf8'));
    const ready = Object.entries(state)
      .filter(([id, e]) => e.status === 'ok' && existsSync(path.join(RUN, 'images', `${id}.webp`)))
      .map(([id]) => id);
    const plants = await db.plant.findMany({
      where: { id: { in: ready }, ownerNurseryId: null },
      select: { id: true, hebrewName: true, imageUrl: true, imageNeedsUpdate: true },
    });
    const todo = plants.filter((p) => !isAiImage(p.imageUrl));
    const work = LIMIT ? todo.slice(0, LIMIT) : todo;
    console.log(
      `יעד: ${target.label} · מוכנות: ${ready.length} · כבר הועלו: ${plants.length - todo.length} · בריצה הזו: ${work.length} (מתוכן ${work.filter((p) => !p.imageUrl).length} בלי תמונה היום)`,
    );
    if (!APPLY) {
      console.log('dry-run — לא נכתב דבר. להחלה: --apply --confirm-production=ai-images');
      return;
    }

    const dir = path.resolve('backups', `ai-images-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    mkdirSync(dir, { recursive: true });
    const manifest: ManifestRow[] = [];
    const save = () => writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1));
    const failures: string[] = [];
    let done = 0;
    for (const p of work) {
      try {
        const bytes = readFileSync(path.join(RUN, 'images', `${p.id}.webp`));
        const newUrl = await uploadToStorage(`${AI_IMAGE_STORAGE_DIR}/${p.id}`, { bytes, type: 'image/webp' });
        // נרשם לפני העדכון: גם אם העדכון נכשל באמצע, השחזור בודק את המצב הנוכחי
        manifest.push({ id: p.id, hebrewName: p.hebrewName, oldUrl: p.imageUrl, oldNeedsUpdate: p.imageNeedsUpdate, newUrl });
        save();
        await swap(db, p.id, p.imageUrl, newUrl, false);
        done++;
        if (done % 25 === 0) console.log(`  ${done}/${work.length}`);
      } catch (e) {
        failures.push(`${p.hebrewName}: ${e instanceof Error ? e.message : e}`);
      }
    }
    console.log(`\nהוחלפו ${done}, נכשלו ${failures.length}. גיבוי: ${dir}`);
    if (failures.length) console.log(`  ${failures.join('\n  ')}`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
