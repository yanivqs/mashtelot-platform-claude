import type { PrismaClient } from '@prisma/client';
import { resolveProductContent } from '@/lib/seo';
import { catalogRevisionInclude, localizeProduct } from '@/lib/catalog-localize';

/**
 * מחיקה ושכפול של מוצר משתלה. מקבל את ה-DB כפרמטר (בר-בדיקה).
 *
 * מחיקה (החלטת בעלים): מוצר בלי הזמנות נמחק לגמרי. מוצר שהוזמן נעלם מהמלאי ומהחנות, וההזמנות נשארות
 * שלמות. הקישור לקטלוג והכתובת משתחררים, כדי שאפשר יהיה לשייך את אותו צמח מחדש.
 */
export async function removeProduct(db: PrismaClient, nurseryId: string, productId: string): Promise<{ ok: boolean; mode?: 'deleted' | 'archived'; title?: string }> {
  const p = await db.nurseryProduct.findFirst({
    where: { id: productId, nurseryId, deletedAt: null },
    include: { plant: true, supply: true, _count: { select: { orderItems: true } } },
  });
  if (!p) return { ok: false };
  const { title } = resolveProductContent(p);

  if (p._count.orderItems === 0) {
    await db.nurseryProduct.delete({ where: { id: p.id } });
    return { ok: true, mode: 'deleted', title };
  }
  await db.$transaction([
    db.nurseryProductCategory.deleteMany({ where: { nurseryProductId: p.id } }),
    db.customerFavorite.deleteMany({ where: { nurseryProductId: p.id } }),
    db.nurseryProduct.update({
      where: { id: p.id },
      data: { deletedAt: new Date(), isActive: false, customTitle: title, plantId: null, supplyId: null, slug: null, customImageUrl: null, galleryImageUrls: [], imageRequired: false, catalogRevisionId: null },
    }),
  ]);
  return { ok: true, mode: 'archived', title };
}

/**
 * שכפול: מוצר חדש ועצמאי, מוסתר ובלי מלאי עד שבעל המשתלה עובר עליו. צמח מהקטלוג יכול להופיע פעם אחת
 * בכל משתלה, ולכן העותק הוא מוצר מותאם עם התוכן של המקור, ולא מקבל עדכונים מהקטלוג.
 */
export async function duplicateProduct(db: PrismaClient, nurseryId: string, productId: string): Promise<{ ok: true; id: string; title: string } | { ok: false }> {
  const found = await db.nurseryProduct.findFirst({
    where: { id: productId, nurseryId, deletedAt: null },
    include: { plant: true, supply: true, categories: true, variants: { orderBy: { sortOrder: 'asc' } }, ...catalogRevisionInclude },
  });
  if (!found) return { ok: false };
  const p = localizeProduct(found);
  const { title, description, image } = resolveProductContent(p);
  const copyTitle = `${title} (עותק)`;

  const copyId = await db.$transaction(async (tx) => {
    const copy = await tx.nurseryProduct.create({
      data: {
        nurseryId,
        customTitle: copyTitle,
        customDescription: description || null,
        customImageUrl: image,
        galleryImageUrls: p.galleryImageUrls,
        price: p.price,
        compareAtPrice: p.compareAtPrice,
        stockQuantity: 0,
        isActive: false,
        alwaysInStock: p.alwaysInStock,
        seoMetaTitle: p.seoMetaTitle,
        seoMetaDescription: p.seoMetaDescription,
        optionLabel: p.optionLabel,
        option2Label: p.option2Label,
        manufacturerId: p.manufacturerId,
        manufacturerCode: p.manufacturerCode,
        categories: { create: found.categories.map((c) => ({ nurseryCategoryId: c.nurseryCategoryId })) },
      },
    });
    // trigger ב-DB יוצר וריאנט ברירת מחדל לכל מוצר חדש: מעדכנים אותו, ומוסיפים את השאר.
    // בלי מלאי, ובלי מק"ט וברקוד שהם ייחודיים במשתלה
    for (const v of found.variants) {
      const data = {
        name: v.name,
        option1: v.option1,
        option2: v.option2,
        colorHex: v.colorHex,
        price: v.price,
        compareAtPrice: v.compareAtPrice,
        imageUrls: v.imageUrls,
        isActive: v.isActive,
        sortOrder: v.sortOrder,
      };
      if (v.isDefault) await tx.productVariant.updateMany({ where: { nurseryProductId: copy.id, isDefault: true }, data });
      else await tx.productVariant.create({ data: { ...data, nurseryId, nurseryProductId: copy.id, isDefault: false } });
    }
    return copy.id;
  });
  return { ok: true, id: copyId, title: copyTitle };
}

/** פעולות על כמה מוצרים יחד מרשימת המלאי */
export const BULK_PRODUCT_OPS = {
  show: 'הצגה באתר',
  hide: 'הסתרה מהאתר',
  always_on: 'תמיד במלאי',
  always_off: 'ביטול "תמיד במלאי"',
  delete: 'מחיקה',
} as const;
export type BulkProductOp = keyof typeof BULK_PRODUCT_OPS;
/** תקרה לבקשה אחת (מלאי של משתלה בודדת) */
export const MAX_BULK_PRODUCTS = 1000;

export function isBulkProductOp(v: unknown): v is BulkProductOp {
  return typeof v === 'string' && Object.hasOwn(BULK_PRODUCT_OPS, v);
}

/**
 * מחיל פעולה על המוצרים שנבחרו, רק מוצרים של המשתלה הזו (מזהים של משתלה אחרת מתעלמים מהם).
 * מחיקה עוברת דרך removeProduct לכל מוצר, כדי שמוצר שהוזמן יישמר בארכיון כמו במחיקה בודדת.
 * הצגה לא עוקפת "ממתין לתמונה": מוצר כזה נשאר מוסתר עד שמעלים לו תמונה.
 */
export async function bulkUpdateProducts(
  db: PrismaClient,
  nurseryId: string,
  rawIds: string[],
  op: BulkProductOp,
): Promise<{ count: number; titles: string[] }> {
  const ids = [...new Set(rawIds.filter(Boolean))].slice(0, MAX_BULK_PRODUCTS);
  if (!ids.length) return { count: 0, titles: [] };
  const where = { id: { in: ids }, nurseryId, deletedAt: null };

  if (op === 'delete') {
    const owned = await db.nurseryProduct.findMany({ where, select: { id: true } });
    const titles: string[] = [];
    for (const { id } of owned) {
      const r = await removeProduct(db, nurseryId, id);
      if (r.ok && r.title) titles.push(r.title);
    }
    return { count: titles.length, titles };
  }

  const data =
    op === 'show' ? { isActive: true } : op === 'hide' ? { isActive: false } : { alwaysInStock: op === 'always_on' };
  const r = await db.nurseryProduct.updateMany({ where, data });
  return { count: r.count, titles: [] };
}
