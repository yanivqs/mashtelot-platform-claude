'use client';

import { useEffect, useRef, useState } from 'react';
import { bulkProductsAction } from './actions';

export const BULK_FORM_ID = 'bulk-products';
const PICK_SELECTOR = `input[type="checkbox"][name="ids"][form="${BULK_FORM_ID}"]`;

/**
 * פעולות על כמה מוצרים יחד. תיבות הסימון בשורות שייכות לטופס הזה (form=bulk-products),
 * ולכן הרשימה עצמה נשארת רכיב שרת. "בחירת הכול" מסמנת את המוצרים שמוצגים עכשיו (אחרי סינון).
 */
export function BulkBar({ signs }: { signs: boolean }) {
  const [count, setCount] = useState(0);
  const [total, setTotal] = useState(0);
  const allRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const boxes = () => [...document.querySelectorAll<HTMLInputElement>(PICK_SELECTOR)];
    const sync = () => {
      const all = boxes();
      const n = all.filter((b) => b.checked).length;
      setCount(n);
      setTotal(all.length);
      if (allRef.current) {
        allRef.current.checked = n > 0 && n === all.length;
        allRef.current.indeterminate = n > 0 && n < all.length;
      }
    };
    sync();
    const onChange = (e: Event) => {
      if (e.target instanceof HTMLInputElement && e.target.matches(PICK_SELECTOR)) sync();
    };
    document.addEventListener('change', onChange);
    return () => document.removeEventListener('change', onChange);
  }, []);

  const toggleAll = (checked: boolean) => {
    for (const b of document.querySelectorAll<HTMLInputElement>(PICK_SELECTOR)) b.checked = checked;
    setCount(checked ? total : 0);
  };

  // אחרי פעולה: הבחירה מתאפסת (גם React מאפס את הטופס), והמונה מתעדכן בהתאם
  const run = async (formData: FormData) => {
    await bulkProductsAction(formData);
    toggleAll(false);
    if (allRef.current) {
      allRef.current.checked = false;
      allRef.current.indeterminate = false;
    }
  };

  const btn = 'rounded-lg border px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-40';
  const none = count === 0;

  return (
    <form
      id={BULK_FORM_ID}
      action={run}
      className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 bg-white/95 px-3 py-2 text-sm shadow-sm backdrop-blur"
      data-testid="bulk-bar"
      onSubmit={(e) => {
        const op = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
        if (op === 'delete' && !confirm(`למחוק ${count} מוצרים? מוצרים שכבר הוזמנו יוסרו מהמלאי ומהחנות, וההזמנות יישמרו.`)) {
          e.preventDefault();
        }
      }}
    >
      <label className="flex items-center gap-2 font-medium text-gray-700">
        <input ref={allRef} type="checkbox" className="h-4 w-4" onChange={(e) => toggleAll(e.target.checked)} aria-label="בחירת כל המוצרים המוצגים" />
        {none ? 'בחירת הכול' : `${count} נבחרו`}
      </label>
      <span className="mx-1 h-5 w-px bg-gray-200" aria-hidden />
      <button name="op" value="show" disabled={none} className={`${btn} border-green-200 text-green-800 hover:bg-green-50`}>
        הצגה באתר
      </button>
      <button name="op" value="hide" disabled={none} className={`${btn} border-gray-200 text-gray-700 hover:bg-gray-50`}>
        הסתרה
      </button>
      <button name="op" value="always_on" disabled={none} className={`${btn} border-brand-200 text-brand-800 hover:bg-brand-50`}>
        תמיד במלאי
      </button>
      <button name="op" value="always_off" disabled={none} className={`${btn} border-gray-200 text-gray-700 hover:bg-gray-50`}>
        ביטול תמיד במלאי
      </button>
      <button name="op" value="delete" disabled={none} className={`${btn} border-red-200 text-red-700 hover:bg-red-50`}>
        מחיקה
      </button>
      {signs && (
        <button
          formAction="/admin/print-shop/plant-signs"
          formMethod="get"
          disabled={none}
          className={`${btn} border-brand-700 text-brand-800 hover:bg-brand-50`}
          data-testid="sign-pick-submit"
          title="הזמנת שלטים מעוצבים מבית הדפוס לצמחים שנבחרו"
        >
          שלטי צמחים לנבחרים
        </button>
      )}
    </form>
  );
}
