import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { formatNumber } from './session';

/**
 * «وصلت المساحة لفين».
 *
 * صورة إيصال التحصيل بتوصل ٤٠٠ كيلو، وبتتحفظ جوه قاعدة البيانات نفسها — يعني القاعدة والنسخة
 * الاحتياطية بتكبر مع كل أسبوع ميدان. ده مش عيب نصلحه، ده منحنى المفروض المسؤول يشوفه قبل ما
 * الديسك يمتلئ، مش يكتشفه من كتابة فشلت.
 *
 * **رقمين مختلفين بيتلخبطوا بسهولة**، والشاشة بتفصلهم عن قصد:
 * - `bytes` حجم الملف كامل، بما فيه صفحات حرة جوه الملف (مساحة VACUUM بيرجّعها).
 * - `diskFreeBytes` المساحة الفاضية على القرص اللي الملف عليه.
 * الأول بيجاوب «الملف كبر قد إيه»، والتاني «فاضل كام قبل ما الكتابة تفشل». عرض الأول في مكان
 * التاني بيوهم بمساحة مش موجودة.
 */
type StorageTable = { table: string; rows: number };
type StorageUsage = {
  bytes: number; freeBytes: number; megabytes: number; tables: StorageTable[];
  receiptsBytes: number; diskFreeBytes: number | null;
};

/** Arabic-Indic digits, like every other figure on the dashboard. */
const num = (value: number) => formatNumber(Number.isFinite(value) ? value : 0);
const size = (bytes: number) => {
  if (bytes < 1024) return `${num(bytes)} بايت`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toLocaleString('ar-EG', { maximumFractionDigits: 1 })} ك.ب`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toLocaleString('ar-EG', { maximumFractionDigits: 1 })} م.ب`;
  return `${(bytes / 1024 / 1024 / 1024).toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.ب`;
};

/**
 * أسماء الجداول إنجليزية في قاعدة البيانات، وقراءتها خام على شاشة عربية مش مفيدة.
 * اللي مالوش ترجمة بيتعرض زي ما هو — الاسم الغامض أوضح من اسم مزوّر.
 */
const tableNames: Record<string, string> = {
  field_collections_v1: 'تحصيل الميدان (وصوره)',
  office_receipts_v1: 'إيصالات المكتب',
  invoice_lines_v1: 'أسطر الفواتير',
  invoices_v1: 'الفواتير',
  stock_lots_v1: 'تشغيلات المخزون',
  stock_movements_v1: 'حركات المخزون',
  audit_log: 'سجل العمليات',
  visits: 'زيارات الميدان',
  gps_points: 'نقاط التتبع',
  users: 'المستخدمون',
  sessions: 'الجلسات',
};

export default function StorageReport() {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      setUsage(await api<StorageUsage>('/api/storage'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'تعذّر تحميل تقرير المساحة.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /**
   * نسبة الملف من القرص. بتتحسب من (الملف + الفاضي على القرص) بس لما القرص معروف؛ قاعدة
   * في الذاكرة مالهاش قرص، وساعتها النسبة ما تظهرش خالص بدل ما تطلع رقم مخترع.
   */
  const diskTotal = usage && usage.diskFreeBytes !== null ? usage.bytes + usage.diskFreeBytes : null;
  const fileShare = diskTotal ? Math.min(100, (usage!.bytes / diskTotal) * 100) : null;
  const biggest = usage?.tables[0]?.rows ?? 0;

  return <section className="panel" aria-label="تقرير المساحة">
    <h3>تقرير المساحة</h3>
    <p className="muted small">
      صور إيصالات التحصيل بتتحفظ جوه قاعدة البيانات، فالقاعدة — ومعاها كل نسخة احتياطية — بتكبر مع شغل الميدان.
      الشاشة دي بتقول المنحنى ده قبل ما الديسك يمتلئ. الحجم بيتقاس من الملف نفسه، فبيشمل مساحة حرة جوه الملف
      كان VACUUM هيرجّعها.
    </p>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="form row">
      <button className="btn ghost sm" onClick={() => void load()} disabled={loading}>
        {loading ? 'جارٍ التحميل…' : 'تحديث'}
      </button>
    </div>

    {usage && <>
      <div className="stats">
        <div className="stat"><span className="muted small">حجم قاعدة البيانات</span><strong>{size(usage.bytes)}</strong></div>
        <div className="stat"><span className="muted small">منها صور إيصالات</span><strong>{size(usage.receiptsBytes)}</strong></div>
        <div className="stat"><span className="muted small">صفحات حرة جوه الملف</span><strong>{size(usage.freeBytes)}</strong></div>
        <div className="stat">
          <span className="muted small">فاضي على القرص</span>
          {/* `null` مش صفر: القاعدة في الذاكرة، ومفيش قرص نسأله. */}
          <strong>{usage.diskFreeBytes === null ? 'مش متاح' : size(usage.diskFreeBytes)}</strong>
        </div>
      </div>

      {fileShare !== null && <>
        <p className="muted small">
          قاعدة البيانات بتاخد {fileShare.toLocaleString('ar-EG', { maximumFractionDigits: 1 })}٪ من مساحة الديسك المتاحة.
        </p>
        {/* التحذير عند ٧٥٪: الباقي بيخلص أسرع مما يبان، والكتابة بتبدأ تفشل عند الامتلاء الكامل. */}
        {fileShare >= 75 && <p className="notice warn" role="alert">
          المساحة المستخدمة وصلت {fileShare.toLocaleString('ar-EG', { maximumFractionDigits: 1 })}٪ من المتاح.
          خد نسخة احتياطية وفضّي الديسك قبل ما الكتابة تفشل.
        </p>}
      </>}

      <h4>أكبر الجداول</h4>
      {usage.tables.length === 0
        ? <p className="muted">مفيش جداول في القاعدة.</p>
        : <div className="kpi-table-wrap"><table className="kpi-table">
          <thead><tr><th>الجدول</th><th>عدد الصفوف</th><th>الحجم النسبي</th></tr></thead>
          <tbody>
            {usage.tables.map(row => <tr key={row.table}>
              <td>{tableNames[row.table] ?? row.table}</td>
              <td className="mono">{num(row.rows)}</td>
              <td><span className="bar storage-bar"><i style={{ width: `${biggest > 0 ? Math.max(1, (row.rows / biggest) * 100) : 0}%` }} /></span></td>
            </tr>)}
          </tbody>
        </table></div>}
      <p className="muted small">
        الترتيب بعدد الصفوف، مش بالبايتات: الجدول اللي صفوفه قليلة وحجمه كبير — زي صور التحصيل — مش هيبان فوق،
        وده اللي بيتقاس في سطر «منها صور إيصالات».
      </p>
    </>}
  </section>;
}
