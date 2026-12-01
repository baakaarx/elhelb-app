import {useEffect, useRef, useState} from 'react';
import {apiBlob} from './api';
import {localMonth} from './dates';

/** Downloads are independent snapshots: corrections can change figures between downloads. */
export default function SalesPeriodExport({timezone}:{timezone?:string}){
 const [kind,setKind]=useState<'month'|'year'>('month');
 const [month,setMonth]=useState(()=>localMonth(timezone));
 const [year,setYear]=useState(()=>localMonth(timezone).slice(0,4));
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const [file,setFile]=useState<{url:string;name:string}|null>(null);
 const request=useRef<AbortController|null>(null);
 useEffect(()=>()=>{request.current?.abort();request.current=null;},[]);
 useEffect(()=>()=>{if(file)URL.revokeObjectURL(file.url);},[file]);
 const period=kind==='month'?month:year;
 async function download(format:'xlsx'|'pdf'){
  if(!/^\d{4}(-\d{2})?$/.test(period)){setError('اختار شهرًا أو سنة صحيحة.');return;}
  if(request.current)return;
  const controller=new AbortController();request.current=controller;
  setBusy(true);setError('');setFile(null);
  try{
   const blob=await apiBlob(`/api/sales/period-report.${format}?period=${encodeURIComponent(period)}`,{signal:controller.signal},'تعذر تنزيل التقرير.');
   if(controller.signal.aborted)return;
   const expected=format==='pdf'?'application/pdf':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
   if(blob.type.split(';')[0]!==expected)throw new Error('تعذر تنزيل ملف صالح. حاول مرة أخرى.');
   const url=URL.createObjectURL(blob),name=`elhelb-sales-${period}.${format}`;setFile({url,name});
   const a=document.createElement('a');a.href=url;a.download=name;document.body.appendChild(a);a.click();a.remove();
  }catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:'تعذر تنزيل التقرير.');}
  finally{if(request.current===controller){request.current=null;setBusy(false);}}
 }
 return <section className="panel" aria-label="تقرير المبيعات الشهري والسنوي">
  <h3>تقرير المبيعات الشهري والسنوي</h3>
  <p className="muted small">الفواتير المؤكدة بصافي التصحيحات وقت التنزيل، حسب تاريخ البيع في توقيت النظام. يعرض مشتريات العملاء وترتيب المهندسين بالقيمة. الحساب المتوقف يظهر (مفصول)، والبيع غير المنسوب أو لحساب محذوف لا يدخل الترتيب. أسماء العملاء والمهندسين هي الأسماء الحالية.</p>
  <p className="muted small">كل تنزيل يُنشأ على حدة؛ لو حدث تصحيح بين تنزيل Excel وPDF قد تختلف الأرقام.</p>
  <div className="work-form"><label className="field"><span>نوع الفترة</span><select value={kind} disabled={busy} onChange={e=>{setKind(e.target.value as typeof kind);setError('');setFile(null);}}><option value="month">شهري</option><option value="year">سنوي</option></select></label>
   {/* The server refuses a period that has not started (400 DATE_FUTURE). The pickers say so
       before the download does: no month after this one, no year after this one. */}
   {kind==='month'?<label className="field"><span>الشهر</span><input type="month" min="1900-01" max={localMonth(timezone)} value={month} disabled={busy} onChange={e=>{setMonth(e.target.value);setFile(null);}} /></label>:<label className="field"><span>السنة</span><input type="number" min="1900" max={Number(localMonth(timezone).slice(0,4))} step="1" value={year} disabled={busy} onChange={e=>{setYear(e.target.value);setFile(null);}} /></label>}
   <button type="button" className="btn primary" disabled={busy||!period} onClick={()=>void download('xlsx')}>تنزيل Excel</button>
   <button type="button" className="btn ghost" disabled={busy||!period} onClick={()=>void download('pdf')}>تنزيل PDF</button></div>
  {busy&&<p role="status">جارٍ إعداد التقرير…</p>}{error&&<p className="error" role="alert">{error}</p>}
  {file&&<p className="notice" role="status">التقرير جاهز. لو التنزيل لم يبدأ، <a href={file.url} download={file.name}>اضغط هنا لحفظ الملف</a>.</p>}
 </section>;
}
