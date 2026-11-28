import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api';
import { dateTimeText } from './dates';
import { formatNumber } from './session';

type Invoice = {id:string;invoiceNumber:number|null;customerName:string;customerPhone:string;warehouseName:string;originalCustomerName:string|null;originalCustomerPhone:string|null;originalWarehouseName:string|null;total:number;paid:number;createdAt:number;corrected:number};
type Results = {invoices:Invoice[];offset:number;hasMore:boolean};
const cash=(n:number)=>`${n.toLocaleString('ar-EG',{maximumFractionDigits:2})} ج.م`;

/** Full-history search is separate from overview's latest-50 list. */
export default function InvoiceSearch({timezone,busy,onOpen}:{timezone?:string;busy:boolean;onOpen:(id:string, mode:'invoice'|'return')=>void}) {
  const [query,setQuery]=useState(''),[searched,setSearched]=useState('');
  const [result,setResult]=useState<Results|null>(null),[loading,setLoading]=useState(false),[error,setError]=useState('');
  const request=useRef(0);
  useEffect(()=>()=>{request.current++;},[]);
  async function load(q:string,offset:number) {
    const id=++request.current;setLoading(true);setError('');setResult(null);setSearched(q);
    try {
      const value=await api<Results>(`/api/sales/invoices?${new URLSearchParams({q,offset:String(offset)})}`);
      if(id===request.current)setResult(value);
    } catch(e) { if(id===request.current)setError(e instanceof Error?e.message:'تعذر البحث في الفواتير.'); }
    finally {if(id===request.current)setLoading(false);}
  }
  function submit(e:FormEvent){e.preventDefault();void load(query.trim(),0);}
  return <details className="panel invoice-search">
    <summary><strong>البحث في كل الفواتير</strong></summary>
    <p className="muted small">ابحث في الفواتير المسجّلة كلها بالعميل أو الهاتف أو رقم الفاتورة أو المخزن.</p>
    <form className="list-tools" onSubmit={submit}>
      <label className="field list-search"><span>بحث في كل الفواتير</span><input type="search" maxLength={120} value={query} onChange={e=>{setQuery(e.target.value);request.current++;setResult(null);setLoading(false);setError('');}} placeholder="الاسم أو رقم الفاتورة" /></label>
      <button className="btn primary sm" disabled={loading}>بحث</button>
    </form>
    {loading&&<p role="status">جارٍ البحث…</p>}{error&&<p className="error" role="alert">{error}</p>}
    {result&&<>
      {result.invoices.length===0?<p className="muted">لا توجد فواتير مطابقة.</p>:<div className="kpi-table-wrap"><table className="kpi-table sales-table"><thead><tr><th>رقم الفاتورة</th><th>العميل</th><th>المخزن</th><th>القيمة الأصلية</th><th>التاريخ</th><th>إجراء</th></tr></thead><tbody>
        {result.invoices.map(i=><tr key={i.id}><td>{i.invoiceNumber===null?'غير متاح':formatNumber(i.invoiceNumber)}</td><td>{i.customerName}{i.customerPhone&&<small> · {i.customerPhone}</small>}{i.originalCustomerName && i.originalCustomerName!==i.customerName && <small>وقت الفاتورة: {i.originalCustomerName}</small>}{i.originalCustomerPhone && i.originalCustomerPhone!==i.customerPhone && <small>هاتف الفاتورة: {i.originalCustomerPhone}</small>}</td><td>{i.warehouseName}{i.originalWarehouseName && i.originalWarehouseName!==i.warehouseName && <small>وقت الفاتورة: {i.originalWarehouseName}</small>}</td><td>{cash(i.total)}{i.corrected?' · عليها تصحيحات':''}</td><td>{dateTimeText(i.createdAt,timezone)}</td><td><button type="button" className="btn ghost sm" disabled={busy} onClick={()=>onOpen(i.id,'invoice')}>الفاتورة</button> <button type="button" className="btn ghost sm" disabled={busy} onClick={()=>onOpen(i.id,'return')}>تسجيل مرتجع</button></td></tr>)}
      </tbody></table></div>}
      {(result.offset>0||result.hasMore)&&<div className="confirm-pair"><button type="button" className="btn ghost sm" disabled={loading||result.offset===0} onClick={()=>void load(searched,Math.max(0,result.offset-30))}>السابق</button><span className="muted small">صفحة {formatNumber(Math.floor(result.offset/30)+1)}</span><button type="button" className="btn ghost sm" disabled={loading||!result.hasMore} onClick={()=>void load(searched,result.offset+30)}>التالي</button></div>}
    </>}
  </details>;
}
