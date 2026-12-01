/** Identical normalization for input and stored text. Never changes the stored records. */
export function foldSearch(value:string):string {
  return value.toLowerCase().normalize('NFKC')
    .replace(/[٠-٩]/g,c=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g,c=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
    .replace(/[\u064b-\u065f\u0670\u0640]/g,'')
    .replace(/[أإآٱ]/g,'ا').replace(/ى/g,'ي')
    // The two spellings every Egyptian name is typed both ways: «فاطمة» and «فاطمه»,
    // «مؤسسة» and «موسسه». Folding the final letter means the office finds the customer
    // whichever way it was written down, and a name entered with the other one is not
    // invisible to search. This only changes the search key; stored records keep their spelling.
    .replace(/ة/g,'ه').replace(/ؤ/g,'و').replace(/ئ/g,'ي')
    .trim();
}
/** Only call with a fixed, trusted SQL column name, never user input. */
export function searchColumn(column:string):string {
  return `fold_search(${column})`;
}
