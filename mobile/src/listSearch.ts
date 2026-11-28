import { useState } from 'react';

export function normalizeListSearch(value: string): string {
  return value.toLocaleLowerCase().normalize('NFKC')
    .replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
    .replace(/[\u064b-\u065f\u0670\u0640]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').trim();
}
export function listMatches(query: string, ...values: (string | number | null | undefined)[]): boolean {
  const needle = normalizeListSearch(query);
  return !needle || normalizeListSearch(values.filter(v => v !== undefined && v !== null).join(' ')).includes(needle);
}

/** Never lose an actionable pending visit behind the preview limit. */
export function useListDisplay<T>(items:T[], matches:(item:T,query:string)=>boolean, important?:(item:T)=>boolean) {
  const [query,setQuery]=useState(''),[collapsed,setCollapsed]=useState(false),[all,setAll]=useState(false);
  const filtered=items.filter(item=>matches(item,query));
  const priority=important?filtered.filter(important):[];
  const ordinary=important?filtered.filter(item=>!important(item)):filtered;
  const displayed=all?filtered:[...priority,...ordinary.slice(0,Math.max(0,10-priority.length))];
  const changeQuery=(value:string)=>{setQuery(value);setCollapsed(false);setAll(false);};
  return {query,changeQuery,collapsed,setCollapsed,all,setAll,filtered,displayed};
}
