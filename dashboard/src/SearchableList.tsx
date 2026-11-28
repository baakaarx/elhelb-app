import { useId, useMemo, useState, type ReactNode } from 'react';
import { formatNumber } from './session';

/** Match Arabic/Western digits and common Arabic letter forms, without changing stored data. */
export function normalizeSearch(value: string): string {
  return value.toLocaleLowerCase().normalize('NFKC')
    .replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
    .replace(/[\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').trim();
}
export const matchesSearch = (query: string, ...values: (string | number | null | undefined)[]) => {
  const needle = normalizeSearch(query);
  return !needle || normalizeSearch(values.filter(v => v !== null && v !== undefined).join(' ')).includes(needle);
};

/** Search is explicitly scoped to supplied rows. Operations and totals never use this filtered list. */
export default function SearchableList<T>({ label, items, text, children, scope, initiallyShowAll = false, query: controlledQuery, onQueryChange }: {
  label: string; items: T[]; text: (item: T) => (string | number | null | undefined)[];
  children: (items: T[]) => ReactNode; scope?: string; initiallyShowAll?: boolean; query?: string; onQueryChange?: (query: string) => void;
}) {
  const [localQuery, setLocalQuery] = useState('');
  const query = controlledQuery ?? localQuery;
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(initiallyShowAll);
  const id = useId();
  const filtered = useMemo(() => items.filter(item => matchesSearch(query, ...text(item))), [items, query, text]);
  const visible = showAll ? filtered : filtered.slice(0, 10);
  return <div className="searchable-list">
    <div className="list-tools">
      <label className="field list-search"><span>بحث في {label}</span><input type="search" value={query} onChange={e => { setLocalQuery(e.target.value); onQueryChange?.(e.target.value); setCollapsed(false); setShowAll(initiallyShowAll); }} placeholder="اكتب للبحث" /></label>
      <button type="button" className="btn ghost sm" aria-expanded={!collapsed} aria-controls={id} onClick={() => setCollapsed(value => !value)}>{collapsed ? 'فتح القائمة' : 'طي القائمة'}</button>
    </div>
    {scope && <p className="muted small">{scope}</p>}
    <p className="muted small" role="status">{query ? `${formatNumber(filtered.length)} نتيجة من ${formatNumber(items.length)}` : `${formatNumber(items.length)} سجل`}{!collapsed && filtered.length > visible.length ? ` · المعروض ${formatNumber(visible.length)}` : ''}</p>
    <div id={id} hidden={collapsed}>
      {filtered.length === 0 && query ? <p className="muted">لا توجد نتائج مطابقة للبحث.</p> : children(visible)}
      {filtered.length > 10 && <button type="button" className="btn ghost sm list-more" onClick={() => setShowAll(value => !value)}>{showAll ? 'عرض أقل' : `عرض كل النتائج (${formatNumber(filtered.length)})`}</button>}
    </div>
  </div>;
}
