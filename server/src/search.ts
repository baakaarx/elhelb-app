/** Common Arabic letter and digit variants for search; original records are never changed. */
export function foldSearch(value:string):string {
  return value.trim().replace(/[٠-٩]/g,c=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g,c=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
    .replace(/[أإآٱ]/g,'ا').replace(/ى/g,'ي');
}
/** Only call with a fixed, trusted SQL column name, never user input. */
export function searchColumn(column:string):string {
  return `replace(replace(replace(replace(replace(lower(coalesce(${column},'')),'أ','ا'),'إ','ا'),'آ','ا'),'ٱ','ا'),'ى','ي')`;
}
