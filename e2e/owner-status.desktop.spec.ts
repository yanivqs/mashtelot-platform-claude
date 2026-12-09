import { PrismaClient } from '@prisma/client';
import { expect, test } from './fixtures';
import { ADMIN } from '../playwright.config';
import { E2E_FOLDER_OWNER, FIX_SHOP } from './global-setup';

test('owner changes product status from the main products list; the store follows', async ({ page }) => {
  await page.goto(`${ADMIN}/admin/login`);
  await page.locator('input[name="email"]').fill(E2E_FOLDER_OWNER.email);
  await page.locator('input[name="password"]').fill(E2E_FOLDER_OWNER.password);
  await page.getByRole('button', { name: 'כניסה' }).click();
  await expect(page).toHaveURL(`${ADMIN}/admin`);

  await page.goto(`${ADMIN}/admin/products`);
  await page.getByRole('button', { name: 'הסתרת בזיליקום' }).click();
  await expect(page.getByRole('button', { name: 'הצגת בזיליקום' })).toBeVisible();
  await page.goto(`${FIX_SHOP}/catalog`);
  await expect(page.getByText('בזיליקום')).toHaveCount(0);

  await page.goto(`${ADMIN}/admin/products`);
  await page.getByRole('button', { name: 'הצגת בזיליקום' }).click();
  await expect(page.getByRole('button', { name: 'הסתרת בזיליקום' })).toBeVisible();
  await page.goto(`${FIX_SHOP}/catalog`);
  await expect(page.getByText('בזיליקום').first()).toBeVisible();

  // קישור לערוץ: הקלדה בשורה ריקה מסמנת אותה, והקישור עולה לחנות; בלי סימון — אזהרה
  const db = new PrismaClient();
  const fix = await db.nursery.findUniqueOrThrow({ where: { subdomain: 'e2efix' } });
  await db.nurseryModule.upsert({
    where: { nurseryId_moduleKey: { nurseryId: fix.id, moduleKey: 'social' } },
    create: { nurseryId: fix.id, moduleKey: 'social', isEnabled: true },
    update: { isEnabled: true },
  });
  await db.$disconnect();
  await page.goto(`${ADMIN}/admin/settings`);
  const url = 'https://wolt.com/he/isr/venue/e2e-shop';
  const row = page.getByRole('textbox', { name: /קישור.*Wolt/ });
  await row.fill(url);
  const box = page.getByRole('checkbox', { name: /Wolt|וולט/ });
  await expect(box).toBeChecked();
  await box.uncheck();
  await expect(page.getByText('הקישור שמור אבל לא מוצג באתר')).toBeVisible();
  await box.check();
  await page.getByRole('button', { name: 'שמירת ערוצים' }).click();
  await expect(page.getByText('נשמר ✓').first()).toBeVisible();
  await page.goto(`${FIX_SHOP}/`);
  await expect(page.getByRole('contentinfo').locator(`a[href="${url}"]`)).toBeVisible();
});

test('store share tags: og:image from the logo, and the catalog does not claim the home url', async ({ page }) => {
  const db = new PrismaClient();
  const fix = await db.nursery.findUniqueOrThrow({ where: { subdomain: 'e2efix' } });
  await db.nursery.update({ where: { id: fix.id }, data: { logoUrl: 'https://img.invalid/logo.png' } });
  try {
    await page.goto(`${FIX_SHOP}/`);
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', 'https://img.invalid/logo.png');
    await page.goto(`${FIX_SHOP}/catalog`);
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', 'https://img.invalid/logo.png');
    await expect(page.locator('meta[property="og:url"]')).toHaveCount(0);
  } finally {
    await db.nursery.update({ where: { id: fix.id }, data: { logoUrl: fix.logoUrl } });
    await db.$disconnect();
  }
});

test('owner selects several products and acts on all of them at once', async ({ page }) => {
  const db = new PrismaClient();
  const fix = await db.nursery.findUniqueOrThrow({ where: { subdomain: 'e2efix' } });
  const titles = [`מרובה E2E א ${Date.now()}`, `מרובה E2E ב ${Date.now()}`];
  await db.nurseryProduct.createMany({ data: titles.map((customTitle) => ({ nurseryId: fix.id, customTitle, price: '9.00', isActive: false })) });
  try {
    await page.goto(`${ADMIN}/admin/login`);
    await page.locator('input[name="email"]').fill(E2E_FOLDER_OWNER.email);
    await page.locator('input[name="password"]').fill(E2E_FOLDER_OWNER.password);
    await page.getByRole('button', { name: 'כניסה' }).click();
    await expect(page).toHaveURL(`${ADMIN}/admin`);

    await page.goto(`${ADMIN}/admin/products?q=${encodeURIComponent('מרובה E2E')}`);
    const bar = page.getByTestId('bulk-bar');
    await expect(bar.getByRole('button', { name: 'הצגה באתר' })).toBeDisabled();
    for (const t of titles) await page.getByRole('checkbox', { name: `בחירת ${t}` }).check();
    await expect(bar).toContainText('2 נבחרו');

    // הצגה + תמיד במלאי
    await bar.getByRole('button', { name: 'הצגה באתר' }).click();
    for (const t of titles) await expect(page.getByRole('button', { name: `הסתרת ${t}` })).toBeVisible();
    await page.getByRole('checkbox', { name: 'בחירת כל המוצרים המוצגים' }).check();
    await bar.getByRole('button', { name: 'תמיד במלאי', exact: true }).click();
    for (const t of titles) await expect(page.getByRole('checkbox', { name: `תמיד במלאי: ${t}` })).toBeChecked();

    // מחיקה עם אישור
    await page.getByRole('checkbox', { name: 'בחירת כל המוצרים המוצגים' }).check();
    page.once('dialog', (d) => d.accept());
    await bar.getByRole('button', { name: 'מחיקה' }).click();
    await expect(page.getByText('לא נמצאו מוצרים.')).toBeVisible();
    expect(await db.nurseryProduct.count({ where: { nurseryId: fix.id, customTitle: { in: titles } } })).toBe(0);
  } finally {
    await db.nurseryProduct.deleteMany({ where: { nurseryId: fix.id, customTitle: { in: titles } } });
    await db.$disconnect();
  }
});
