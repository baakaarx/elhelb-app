import {useEffect,useState} from 'react';
import {ApiError,api,apiBlob} from './api';
import { dateTimeText } from './dates';

export type Detail={type:'sale'|'receipt';record:{id:string;invoiceNumber?:number;customerId:string;total?:number;paid:number;createdAt:number;actorName:string;currentName:string;currentPhone?:string;currentGovernorate?:string;currentDistrict?:string;currentVillage?:string;currentWarehouse?:string};
 snapshot:{customerName:string;phone:string;governorate:string;district:string;village:string;warehouseName:string;repName:string}|null;
 lines:{id:string;name:string;unit:string;unitSize:string;qty:number;price:number;amount:number;corrected:number;returned:number;correctedAmount:number}[];
 events:{id:string;reason:string;cashKind:'error'|'refund'|null;cash:number;actorName:string;createdAt:number;lines:{name:string;unit:string;unitSize:string;corrected:number;returned:number;damaged?:number;damagedWarehouseName?:string|null;amount:number;stockKind:'returned'|'error'|null}[]}[];
 revision:number;version:string;balancePiasters:number;cashRemaining:number};
export const cashP=(p:number)=>`${(p/100).toLocaleString('ar-EG',{maximumFractionDigits:2})} ج.م`;
export const qtyM=(m:number)=>(m/1000).toLocaleString('ar-EG',{maximumFractionDigits:3});
export function CorrectionHistory({detail,timezone}:{detail:Detail;timezone?:string}) {
 return <>{detail.events.length>0&&<div><h4>سجل التصحيحات</h4>{detail.events.map(e=><div key={e.id} className="invoice-event"><p><strong>{dateTimeText(e.createdAt,timezone)} · {e.actorName}</strong> · {e.reason}</p>
  <p className="small">مرجع التصحيح: <span dir="ltr">{e.id}</span></p>
  {e.lines.map((l,i)=><p key={i}>{l.name}: كمية مصححة {qtyM(l.corrected)} {l.unit} {l.unitSize}، قيمة مصححة {cashP(l.amount)} {l.stockKind&&l.returned-(l.damaged??0)>0&&` · ${l.stockKind==='error'?'لم تخرج والخصم كان خطأ':'رجعت لمخزن الفاتورة'}: ${qtyM(l.returned-(l.damaged??0))}`}{(l.damaged??0)>0&&` · تالف إلى ${l.damagedWarehouseName || 'مخزن التالف'}: ${qtyM(l.damaged??0)}`}</p>)}
  {e.cashKind&&<p>{e.cashKind==='error'?'مبلغ سُجل خطأ ولم يُستلم':'مبلغ أُعيد للعميل'}: {cashP(e.cash)}</p>}
 </div>)}</div>}</>;
}
export default function SaleInvoice({detail,timezone,onBack,onRefresh}:{detail:Detail;timezone?:string;onBack:()=>void;onRefresh:(detail:Detail)=>void}) {
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[stale,setStale]=useState(false);
 const [file,setFile]=useState<string>('');
 useEffect(()=>()=>{if(file)URL.revokeObjectURL(file);},[file]);
 const detailPath=`/api/sales/corrections/sale/${encodeURIComponent(detail.record.id)}`;
 /*
  * What the returns took off this sale.
  *
  * `correctedAmount` is what the correction removed from *this* line; `corrected - returned` is the
  * part written off without any goods coming back. Both reduce the invoice, so both count — the
  * invoice total has to fall by exactly what the shelf got back.
  */
 const returnedValue=detail.lines.reduce((sum,l)=>sum+l.correctedAmount,0);

 async function refresh(){setBusy(true);setError('');try{onRefresh(await api<Detail>(detailPath));setStale(false);}catch(e){setError(e instanceof Error?e.message:'تعذر تحديث الفاتورة.');}finally{setBusy(false);}}
 async function print(){setBusy(true);setError('');try{
  const latest=await api<Detail>(detailPath);
  if(latest.version!==detail.version){setStale(true);setError('الفاتورة اتغيرت. حدّثها وراجعها قبل الطباعة.');return;}
  window.print();
 }catch(e){setError(e instanceof Error?e.message:'تعذر مراجعة الفاتورة قبل الطباعة.');}finally{setBusy(false);}}
 async function download(){setBusy(true);setError('');try{
  const blob=await apiBlob(`/api/sales/invoice/${encodeURIComponent(detail.record.id)}/pdf?version=${encodeURIComponent(detail.version)}`,{},'تعذر تنزيل الفاتورة.');
  if(blob.type.split(';')[0]!=='application/pdf')throw new Error('تعذر تنزيل ملف PDF صالح. حاول مرة أخرى.');
  const url=URL.createObjectURL(blob);setFile(url);
  const a=document.createElement('a');a.href=url;a.download=`invoice-${detail.record.invoiceNumber}.pdf`;document.body.appendChild(a);a.click();a.remove();
 }catch(e){if(e instanceof ApiError&&e.code==='INVOICE_CHANGED')setStale(true);setError(e instanceof Error?e.message:'تعذر تنزيل الفاتورة.');}finally{setBusy(false);}}
 const r=detail.record,c=detail.snapshot??{customerName:r.currentName,phone:r.currentPhone??'',governorate:r.currentGovernorate??'',district:r.currentDistrict??'',village:r.currentVillage??'',warehouseName:r.currentWarehouse??'',repName:''};
 /* What is still owed. Negative means the customer paid more than the goods come to, so the office
    owes him — a direction the invoice has to name rather than leave as a minus sign to interpret. */
 const balance=(r.total??0)-returnedValue-r.paid;
 return <><div className="filters"><button className="btn primary" disabled={busy||stale} onClick={()=>void print()}>طباعة الفاتورة</button><button className="btn ghost" disabled={busy||stale} onClick={()=>void download()}>تحميل PDF</button><button className="btn ghost" disabled={busy} onClick={onBack}>رجوع للحساب</button></div>
  {file&&!stale&&<p className="notice" role="status">ملف الفاتورة جاهز. لو التنزيل ما بدأش، <a href={file} download={`invoice-${detail.record.invoiceNumber}.pdf`}>اضغط هنا لحفظ PDF</a> أو <a href={file} target="_blank" rel="noopener noreferrer">افتح الفاتورة في صفحة جديدة</a>. لو المتصفح منع الاثنين داخل المعاينة، افتح النظام في تبويب مستقل ثم حاول تاني.</p>}
  {!detail.snapshot&&<p className="notice">للمكتب: بيانات العميل المعروضة هي البيانات الحالية لأن النسخة وقت البيع غير محفوظة. راجعها قبل تسليم الفاتورة.</p>}
  {error&&<p className="error" role="alert">{error}</p>}{stale&&<button className="btn ghost" disabled={busy} onClick={()=>void refresh()}>تحديث الفاتورة ومراجعتها</button>}
  <article className="panel invoice-print" dir="rtl">
  <header className="invoice-brand"><div className="invoice-title"><h2>الهلب جروب</h2><h3>فاتورة بيع</h3><p>فاتورة معتمدة من مجموعة الهلب جروب</p></div><div className="invoice-logo"><img src="/elhelb-logo.png" alt="شعار الهلب جروب" /></div></header>
  {detail.events.length>0&&<p className="notice"><strong>على الفاتورة مرتجع — التفاصيل في الجدول وسجل الحركات بالأسفل.</strong></p>}
  <div className="invoice-meta"><p>رقم الفاتورة: <strong>{r.invoiceNumber}</strong></p><p>تاريخ البيع: {dateTimeText(r.createdAt,timezone)}</p>
  <p>{detail.snapshot?'العميل':'العميل (البيانات الحالية)'}: <strong>{c.customerName}</strong> {c.phone}</p><p>{[c.governorate,c.district,c.village].filter(Boolean).join(' · ')}</p></div>
  <div className="kpi-table-wrap"><table className="kpi-table"><thead><tr><th>الصنف</th><th>الكمية</th><th>سعر الوحدة</th><th>القيمة</th></tr></thead><tbody>{detail.lines.flatMap(l=>[
      <tr key={l.id}><td>{l.name} · {l.unit} {l.unitSize}</td><td>{qtyM(l.qty)} {l.unit}</td><td>{cashP(l.price)}</td><td>{cashP(l.amount)}</td></tr>,
      /* A return is a line under the item it reduced, not a footnote: the person reading the invoice
         has to be able to subtract it by eye and reach the total below. */
      l.returned>0&&<tr key={`${l.id}-ret`} className="invoice-return-row"><td>↳ مرتجع</td><td>{qtyM(l.returned)} {l.unit}</td><td>{cashP(l.price)}</td><td>− {cashP(l.correctedAmount+(l.corrected>l.returned?Math.round((l.corrected-l.returned)*l.price):0))}</td></tr>,
    ])}
      {/* The arithmetic the reader came for, inside the table where the numbers are. */}
      <tr className="invoice-total-row"><td colSpan={3}>إجمالي الفاتورة</td><td>{cashP(r.total??0)}</td></tr>
      {returnedValue>0&&<>
        <tr className="invoice-return-row"><td colSpan={3}>المرتجع</td><td>− {cashP(returnedValue)}</td></tr>
        <tr className="invoice-net-row"><td colSpan={3}><strong>الصافي بعد المرتجع</strong></td><td><strong>{cashP((r.total??0)-returnedValue)}</strong></td></tr>
      </>}
    </tbody></table></div>
  <div className="invoice-totals">
    <div className="invoice-total"><span>المدفوع وقت البيع</span><strong>{cashP(r.paid)}</strong></div>
    {/* A customer who paid more than the goods are worth is owed the difference, not charged it.
        Printing a negative as «الباقي على العميل» turns our debt into his. */}
    {balance<0
      ? <div className="invoice-total invoice-credit"><span>رصيد لصالح العميل</span><strong>{cashP(-balance)}</strong></div>
      : <div className="invoice-total"><span>الباقي على العميل</span><strong>{cashP(balance)}</strong></div>}
  </div>
  <p>المبالغ تخص وقت البيع؛ الدفعات اللاحقة تُراجع في كشف حساب العميل.</p>
  <CorrectionHistory detail={detail} timezone={timezone} />
  {detail.events.length>0&&<p><strong>قيمة البيعة الحالية بعد تصحيح الأصناف: {cashP((r.total??0)-detail.lines.reduce((sum,l)=>sum+l.correctedAmount,0))}</strong></p>}
  </article></>;
}
