/** Identical normalization for input and stored text. Never changes the stored records. */
export function foldSearch(value:string):string {
  return value.toLowerCase().normalize('NFKC')
    .replace(/[٠-٩]/g,c=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g,c=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
    .replace(/[\u064b-\u065f\u0670\u0640]/g,'')
    .replace(/[أإآٱ]/g,'ا').replace(/ى/g,'ي').trim();
}
/** Only call with a fixed, trusted SQL column name, never user input. */
export function searchColumn(column:string):string {
  return `fold_search(${column})`;
}
