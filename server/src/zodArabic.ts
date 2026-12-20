import { z } from 'zod';

/**
 * Arabic for every validation message the API did not write itself.
 *
 * Zod 4 ships English defaults, and `issues[0].message` is exactly what the customer book, the
 * product form and the price list now put in `error` — so a hand-typed 200-character name or a
 * stale client sending `active: "yes"` greeted the manager with `Too big: expected string to have
 * <=120 characters` inside an otherwise fully Arabic screen. Every message the schemas *do* spell
 * out is still used unchanged: `customError` only runs when no error was provided.
 *
 * The type names are left as-is on purpose. They are the field names of the API contract the
 * client already sends (`string`, `boolean`, `number`), not prose, and translating them would
 * make a payload bug harder to diagnose on both sides.
 */
const MAX_LISTED_OPTIONS = 6;

function optionsLabel(values: readonly unknown[] | undefined): string {
  if (!values?.length) return '';
  const shown = values.slice(0, MAX_LISTED_OPTIONS).map(value => `«${String(value)}»`).join('، ');
  return values.length > MAX_LISTED_OPTIONS ? `${shown}…` : shown;
}

export function installArabicValidation(): void {
  z.config({
    customError: issue => {
      switch (issue.code) {
        case 'invalid_type':
          // A missing key and a wrong-typed one are different sentences to the person typing.
          return { message: issue.input === undefined
            ? `الحقل مطلوب (${String(issue.expected)}).`
            : `النوع غير صحيح: المطلوب ${issue.expected}.` };
        case 'too_big':
          /*
           * «أطول/أقصر» are what these said, and they are words about text.
           *
           * Zod raises the same two codes for a number below its minimum and a string under its
           * length, so an operator who typed `-5` into a cost field read «القيمة أقصر من
           * المسموح — الحد 0» — a sentence about a word, describing a number. `issue.origin`
           * carries the distinction, so each kind gets the sentence it deserves.
           */
          return { message: issue.origin === 'number'
            ? `القيمة أكبر من المسموح — الحد الأقصى ${issue.maximum}.`
            : `القيمة أطول من المسموح — الحد ${issue.maximum} حرفًا.` };
        case 'too_small':
          return { message: issue.origin === 'number'
            ? `القيمة أصغر من المسموح — الحد الأدنى ${issue.minimum}.`
            : `القيمة أقصر من المسموح — الحد ${issue.minimum} حرفًا.` };
        case 'invalid_value': {
          const allowed = optionsLabel(issue.values);
          return { message: allowed ? `اختَر قيمة من المسموح: ${allowed}.` : 'القيمة غير مسموحة.' };
        }
        case 'invalid_format': {
          const byFormat: Record<string, string> = {
            email: 'اكتب بريدًا إلكترونيًا صحيحًا.',
            uuid: 'المعرّف غير صحيح.',
            url: 'اكتب رابطًا صحيحًا.',
            datetime: 'التاريخ والوقت غير صحيحين.',
            date: 'التاريخ غير صحيح.',
            time: 'الوقت غير صحيح.',
            regex: 'الصيغة غير صحيحة.',
            starts_with: 'بداية النص غير صحيحة.',
            ends_with: 'نهاية النص غير صحيحة.',
            includes: 'النص لا يحتوي على المطلوب.',
          };
          return { message: byFormat[String(issue.format)] ?? 'الصيغة غير صحيحة.' };
        }
        case 'unrecognized_keys':
          return { message: `حقول غير معروفة في الطلب: ${optionsLabel(issue.keys)}.` };
        case 'not_multiple_of':
          return { message: `القيمة لازم تكون من مضاعفات ${issue.divisor}.` };
        case 'invalid_union':
          return { message: 'بيانات الطلب لا تطابق أي صيغة مقبولة.' };
        case 'invalid_key':
          return { message: 'مفتاح غير صحيح في البيانات.' };
        case 'invalid_element':
          return { message: 'عنصر غير صحيح داخل القائمة.' };
        default:
          return undefined;
      }
    },
  });
}
