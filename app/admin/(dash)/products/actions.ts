'use server';

import { revalidatePath } from 'next/cache';
import { parseProductManufacturer, setDefaultVariantCodes } from '@/lib/manufacturers-admin';
import { createNurseryPlantProduct, savePlantDetails } from '@/lib/nursery-plants';
import { parsePlantFields } from '@/lib/plant-fields';
import { restoreSyncField } from '@/lib/catalog-sync-admin';
import { refreshStore } from '@/lib/store-refresh';
import { redirect } from 'next/navigation';
import { prisma } from '@/lib/prisma';
import { requireNurseryAction } from '@/lib/nursery-scope';
import { assertOwnedBy } from '@/lib/ownership';
import { setOnHandStock } from '@/lib/order-service';
import { recordAudit } from '@/lib/audit';
import { BULK_PRODUCT_OPS, bulkUpdateProducts, duplicateProduct, isBulkProductOp, removeProduct } from '@/lib/product-admin';
import { parseGalleryUrls } from '@/lib/product-gallery';
import { saveRedirect } from '@/lib/redirects-admin';
import { rateLimit } from '@/lib/rate-limit';
import { suggestSlugWithAi } from '@/lib/ai-slug';
import { isReservedProductSlug, normalizeProductSlug, productSlug } from '@/lib/utils';

/** המוצר שייך למשתלת המשתמש המחובר (ללא עקיפה לסופר-אדמין — C-P1-01). */
async function ownedProduct(
  productId: string,
): Promise<{ nurseryId: string; actorEmail: string | null }> {
  const { user, nurseryId } = await requireNurseryAction({ any: ['plant_catalog', 'supplies'] });
  await assertOwnedBy(prisma, 'nurseryProduct', productId, nurseryId);
  return { nurseryId, actorEmail: user.email };
}

function toDecimalString(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n.toFixed(2) : null;
}

export interface ProductFormState {
  ok?: boolean;
  error?: string;
}

async function syncProductCategories(
  productId: string,
  nurseryId: string,
  rawIds: string[],
): Promise<void> {
  const owned = await prisma.nurseryCategory.findMany({
    where: { nurseryId, id: { in: rawIds } },
    select: { id: true },
  });
  await prisma.$transaction([
    prisma.nurseryProductCategory.deleteMany({ where: { nurseryProductId: productId } }),
    prisma.nurseryProductCategory.createMany({
      data: owned.map((c) => ({ nurseryProductId: productId, nurseryCategoryId: c.id })),
    }),
  ]);
}

function optionalUrl(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? '').trim();
  return s || null;
}

export async function updateProduct(
  _prev: ProductFormState,
  formData: FormData,
): Promise<ProductFormState> {
  const id = String(formData.get('id') || '');
  try {
    const { nurseryId, actorEmail } = await ownedProduct(id);
    const before = await prisma.nurseryProduct.findUnique({
      where: { id },
      select: { price: true, stockQuantity: true, slug: true, customTitle: true, manufacturerId: true, plant: { select: { hebrewName: true } }, supply: { select: { title: true } } },
    });

    const price = toDecimalString(formData.get('price'));
    if (!price) return { error: 'מחיר לא תקין' };

    // כתובת המוצר: אותיות לועזיות, ספרות ומקפים; ייחודית במשתלה
    let slug = before?.slug ?? null;
    if (formData.has('slug')) {
      const raw = String(formData.get('slug') || '');
      slug = normalizeProductSlug(raw);
      if (raw.trim() && !slug) return { error: 'כתובת לא תקינה — אותיות באנגלית, ספרות ומקפים בלבד' };
      if (slug && isReservedProductSlug(slug)) return { error: 'הכתובת לא יכולה להיות מזהה — בחרו מילים' };
      if (slug && slug !== before?.slug) {
        const taken = await prisma.nurseryProduct.findFirst({ where: { nurseryId, slug, id: { not: id } }, select: { id: true } });
        if (taken) return { error: 'הכתובת כבר בשימוש במוצר אחר' };
      }
    }
    const customImageUrl = optionalUrl(formData.get('customImageUrl'));
    // הטופס שולח את הגלריה תמיד (גם ריקה) — סימון שהשדה קיים, כדי שטופס אחר לא ימחק אותה בטעות
    const galleryImageUrls = formData.has('galleryPresent') ? parseGalleryUrls(formData.getAll('galleryImageUrls'), customImageUrl) : undefined;

    // מלאי ברמת המוצר רק כשיש וריאנט יחיד (השדה לא מוצג כשיש כמה — המלאי לכל וריאנט, §7.01)
    const stockField = formData.get('stockQuantity');
    let nextStock = before?.stockQuantity ?? 0;
    if (stockField !== null) {
      const stock = parseInt(String(stockField || '0'), 10);
      nextStock = Number.isFinite(stock) && stock >= 0 ? stock : 0;
      // דרך שירות המלאי — לא מתחת לכמות השמורה להזמנות, ונרשם כתנועת מלאי (C-P1-02)
      const stockRes = await setOnHandStock(prisma, { nurseryId, productId: id, quantity: nextStock, actorEmail });
      if (!stockRes.ok) return { error: stockRes.error };
    }

    // יצרן וקוד יצרן (הטופס שולח את השדות תמיד)
    let manufacturerData = {};
    if (formData.has('manufacturerId')) {
      const m = await parseProductManufacturer(
        prisma,
        { manufacturerId: String(formData.get('manufacturerId') || ''), manufacturerCode: String(formData.get('manufacturerCode') || '') },
        before?.manufacturerId ?? null,
      );
      if (!m.ok) return { error: m.error };
      manufacturerData = m.data;
    }
    // מק"ט וברקוד — רק במוצר עם וריאנט יחיד (כשיש כמה — בעורך הווריאנטים)
    if (formData.has('variantBarcode')) {
      const codes = await setDefaultVariantCodes(prisma, id, String(formData.get('variantSku') || ''), String(formData.get('variantBarcode') || ''));
      if (!codes.ok) return { error: codes.error };
    }

    await prisma.nurseryProduct.update({
      where: { id },
      data: {
        ...manufacturerData,
        price,
        compareAtPrice: toDecimalString(formData.get('compareAtPrice')),
        isActive: formData.get('isActive') === 'on',
        alwaysInStock: formData.get('alwaysInStock') === 'on',
        customTitle: (String(formData.get('customTitle') || '').trim() || null),
        customDescription: (String(formData.get('customDescription') || '').trim() || null),
        customImageUrl,
        ...(galleryImageUrls ? { galleryImageUrls } : {}),
        slug,
        // הועלתה תמונה משלכם — המוצר כבר לא ממתין לתמונה
        ...(customImageUrl ? { imageRequired: false } : {}),
        seoMetaTitle: (String(formData.get('seoMetaTitle') || '').trim() || null),
        seoMetaDescription: (String(formData.get('seoMetaDescription') || '').trim() || null),
        ...(formData.has('optionLabel')
          ? { optionLabel: String(formData.get('optionLabel') || '').trim().slice(0, 40) || null }
          : {}),
        ...(formData.has('option2Label')
          ? { option2Label: String(formData.get('option2Label') || '').trim().slice(0, 40) || null }
          : {}),
      },
    });

    await syncProductCategories(id, nurseryId, formData.getAll('categoryIds').map(String));

    // הכתובת השמורה הקודמת ממשיכה לעבוד — הפניה קבועה לכתובת החדשה
    if (before?.slug && before.slug !== slug) {
      const title = String(formData.get('customTitle') || '').trim() || before.customTitle || before.plant?.hebrewName || before.supply?.title || 'מוצר';
      const res = await saveRedirect(prisma, nurseryId, `/product/${before.slug}`, `/product/${productSlug(id, title, slug)}`);
      if (!res.ok) console.warn('[products] הפניה מהכתובת הקודמת לא נשמרה', res.error);
    }

    if (before) {
      const priceChanged = before.price.toString() !== price;
      const stockChanged = before.stockQuantity !== nextStock;
      if (priceChanged || stockChanged) {
        await recordAudit({
          nurseryId,
          actorEmail,
          action: 'product.update',
          entityType: 'NurseryProduct',
          entityId: id,
          metadata: {
            ...(priceChanged ? { priceBefore: before.price.toString(), priceAfter: price } : {}),
            ...(stockChanged
              ? { stockBefore: before.stockQuantity, stockAfter: nextStock }
              : {}),
          },
        });
      }
    }

    revalidatePath('/admin/products');
    revalidatePath(`/admin/products/${id}`);
    refreshStore();
    return { ok: true };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'שגיאה בעדכון' };
  }
}

export type SuggestSlugState = { slug?: string; error?: string };

/** הצעת כתובת באנגלית עם AI (נספר לחיוב — lib/ai-slug.ts). */
export async function suggestProductSlug(productId: string, title: string): Promise<SuggestSlugState> {
  const { nurseryId, actorEmail } = await ownedProduct(productId);
  const rl = await rateLimit(`ai-slug:${nurseryId}`, 30, 60 * 60 * 1000);
  if (!rl.ok) return { error: 'הגעתם למגבלת ההצעות לשעה — נסו שוב מאוחר יותר' };
  const p = await prisma.nurseryProduct.findUnique({
    where: { id: productId },
    select: { plantId: true, supplyId: true, plant: { select: { latinName: true } } },
  });
  return suggestSlugWithAi({
    nurseryId,
    actorEmail,
    title: String(title || '').trim().slice(0, 120) || 'מוצר',
    latinName: p?.plant?.latinName ?? null,
    kind: p?.plantId ? 'plant' : p?.supplyId ? 'garden supply' : null,
  });
}

export async function createCustomProduct(
  _prev: ProductFormState,
  formData: FormData,
): Promise<ProductFormState> {
  // "צמח" = צמח פרטי של המשתלה עם כל הנתונים הבוטניים (lib/nursery-plants.ts) — דורש את מודול הצמחים
  const isPlant = formData.get('kind') === 'plant';
  const { user, nurseryId } = await requireNurseryAction(isPlant ? { all: ['plant_catalog'] } : { any: ['plant_catalog', 'supplies'] });
  const plantFields = isPlant ? parsePlantFields(formData) : {};

  const title = isPlant ? (plantFields.hebrewName ?? '') : String(formData.get('customTitle') || '').trim();
  if (!title) return { error: isPlant ? 'יש להזין שם לצמח' : 'יש להזין שם למוצר' };

  const price = toDecimalString(formData.get('price'));
  if (!price) return { error: 'מחיר לא תקין' };

  const stock = parseInt(String(formData.get('stockQuantity') || '0'), 10);
  const m = await parseProductManufacturer(prisma, {
    manufacturerId: String(formData.get('manufacturerId') || ''),
    manufacturerCode: String(formData.get('manufacturerCode') || ''),
  });
  if (!m.ok) return { error: m.error };

  const customDescription = String(formData.get('customDescription') || '').trim() || null;
  const productData = {
    ...m.data,
    customTitle: isPlant ? null : title,
    price,
    compareAtPrice: toDecimalString(formData.get('compareAtPrice')),
    stockQuantity: Number.isFinite(stock) && stock >= 0 ? stock : 0,
    isActive: formData.get('isActive') === 'on',
    alwaysInStock: formData.get('alwaysInStock') === 'on',
    customDescription,
    customImageUrl: optionalUrl(formData.get('customImageUrl')),
    seoMetaTitle: String(formData.get('seoMetaTitle') || '').trim() || null,
    seoMetaDescription: String(formData.get('seoMetaDescription') || '').trim() || null,
  };
  let product: { id: string };
  if (isPlant) {
    const res = await createNurseryPlantProduct(prisma, {
      nurseryId,
      fields: plantFields,
      submit: formData.get('submitToCatalog') === 'on',
      description: customDescription,
      product: productData,
      actor: user.email,
    });
    if (!res.ok) return { error: res.error };
    product = { id: res.productId };
    await recordAudit({ nurseryId, actorEmail: user.email, action: 'plant.created', entityType: 'Plant', entityId: res.plantId, metadata: { name: title, submitted: formData.get('submitToCatalog') === 'on' } });
  } else {
    product = await prisma.nurseryProduct.create({ data: { nurseryId, ...productData } });
  }

  const codes = await setDefaultVariantCodes(prisma, product.id, String(formData.get('variantSku') || ''), String(formData.get('variantBarcode') || ''));
  await syncProductCategories(product.id, nurseryId, formData.getAll('categoryIds').map(String));

  revalidatePath('/admin/products');
  refreshStore();
  // המוצר נוצר גם אם הברקוד תפוס — ממשיכים לעריכה כדי לתקן
  redirect(codes.ok ? '/admin/products' : `/admin/products/${product.id}?new=1`);
}

/** מחיקה: מוצר שהוזמן נעלם מהמלאי ומהחנות, וההזמנות נשארות שלמות. */
export async function deleteProduct(formData: FormData): Promise<void> {
  const id = String(formData.get('id') || '');
  const { nurseryId, actorEmail } = await ownedProduct(id);
  const r = await removeProduct(prisma, nurseryId, id);
  if (r.ok) {
    await recordAudit({ nurseryId, actorEmail, action: r.mode === 'archived' ? 'product.archived' : 'product.deleted', entityType: 'NurseryProduct', entityId: id, metadata: { title: r.title } });
  }
  revalidatePath('/admin/products');
  refreshStore();
  redirect('/admin/products');
}

/** שכפול: העותק מוסתר ובלי מלאי, ונפתח לעריכה. */
export async function duplicateProductAction(formData: FormData): Promise<void> {
  const id = String(formData.get('id') || '');
  const { nurseryId, actorEmail } = await ownedProduct(id);
  const r = await duplicateProduct(prisma, nurseryId, id);
  if (!r.ok) redirect('/admin/products');
  await recordAudit({ nurseryId, actorEmail, action: 'product.duplicated', entityType: 'NurseryProduct', entityId: r.id, metadata: { from: id, title: r.title } });
  revalidatePath('/admin/products');
  refreshStore();
  redirect(`/admin/products/${r.id}`);
}

/** "תמיד במלאי" ישירות מרשימת המלאי — זמין למכירה בלי קשר לכמות. */
export async function toggleAlwaysInStock(formData: FormData): Promise<void> {
  const id = String(formData.get('id') || '');
  const { nurseryId, actorEmail } = await ownedProduct(id);
  const p = await prisma.nurseryProduct.findUniqueOrThrow({ where: { id }, select: { alwaysInStock: true } });
  const alwaysInStock = !p.alwaysInStock;
  await prisma.nurseryProduct.update({ where: { id }, data: { alwaysInStock } });
  await recordAudit({
    nurseryId,
    actorEmail,
    action: 'product.update',
    entityType: 'NurseryProduct',
    entityId: id,
    metadata: { alwaysInStockBefore: !alwaysInStock, alwaysInStockAfter: alwaysInStock },
  });
  revalidatePath('/admin/products');
  revalidatePath(`/admin/products/${id}`);
  refreshStore();
}

/** פעולה על כל המוצרים שסומנו ברשימת המלאי (הצגה, הסתרה, תמיד במלאי, מחיקה). */
export async function bulkProductsAction(formData: FormData): Promise<void> {
  const op = formData.get('op');
  if (!isBulkProductOp(op)) return;
  const ids = formData.getAll('ids').map(String);
  const { user, nurseryId } = await requireNurseryAction({ any: ['plant_catalog', 'supplies'] });
  const r = await bulkUpdateProducts(prisma, nurseryId, ids, op);
  if (r.count) {
    await recordAudit({
      nurseryId,
      actorEmail: user.email,
      action: op === 'delete' ? 'product.bulk_deleted' : 'product.bulk_update',
      entityType: 'NurseryProduct',
      metadata: { op, label: BULK_PRODUCT_OPS[op], count: r.count, ...(r.titles.length ? { titles: r.titles.slice(0, 50) } : {}) },
    });
  }
  revalidatePath('/admin/products');
  refreshStore();
}

export interface PlantDetailsState {
  ok?: boolean;
  error?: string;
  mode?: 'private' | 'local';
}

/** פרטי הצמח בעורך המוצר: צמח פרטי — נשמר בצמח; צמח מהקטלוג — שינוי מקומי לחנות הזו. */
export async function savePlantDetailsAction(_prev: PlantDetailsState, formData: FormData): Promise<PlantDetailsState> {
  const id = String(formData.get('id') || '');
  try {
    const { nurseryId, actorEmail } = await ownedProduct(id);
    // כפתור "החזר לנתוני הקטלוג" ליד שדה
    const restore = String(formData.get('restoreField') || '');
    if (restore) {
      const r = await restoreSyncField(prisma, { nurseryId, productId: id, field: restore, actorEmail });
      if (!r.ok) return { error: r.error };
    } else {
      const res = await savePlantDetails(prisma, {
        nurseryId,
        productId: id,
        fields: parsePlantFields(formData),
        submit: formData.has('submitPresent') ? formData.get('submitToCatalog') === 'on' : undefined,
        actor: actorEmail,
      });
      if (!res.ok) return { error: res.error };
    }
    revalidatePath(`/admin/products/${id}`);
    revalidatePath('/admin/products');
    refreshStore();
    return { ok: true };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'שגיאה בשמירה' };
  }
}
