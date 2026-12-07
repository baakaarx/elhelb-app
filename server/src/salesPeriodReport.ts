import {createHash} from 'node:crypto';
import type {Store} from './db.js';
import {dayBounds,localDate} from './geo.js';
import {buildXlsx, type CellValue} from './xlsx.js';

export type SalesPeriodItem={month:string;customerId:string;customerName:string;productId:string;productName:string;unit:string;unitSize:string;qty:number;amount:number};
/** Stable, compact customer reference avoids merging people with the same name in printed output. */
export function customerRef(id:string):string{return createHash('sha256').update(id).digest('hex').slice(0,12);}
export type SalesPeriodRep={id:string;name:string;amount:number;count:number};
export type SalesPeriodReport={period:string;timezone:string;generatedAt:number;total:number;unassignedTotal:number;items:SalesPeriodItem[];reps:SalesPeriodRep[]};

function bounds(period:string,timezone:string){
 if(!/^\d{4}(-\d{2})?$/.test(period))throw Object.assign(new Error('اختار شهرًا أو سنة صحيحة.'),{statusCode:400});
 const year=Number(period.slice(0,4)),month=period.length===7?Number(period.slice(5)):null;
 if(year<1900||year>9998||(month!==null&&(month<1||month>12)))throw Object.assign(new Error('اختار شهرًا أو سنة صحيحة.'),{statusCode:400});
 const first=month?`${period}-01`:`${period}-01-01`;
 // A period that has not started yet holds no confirmed sale. Answering it built a report of
 // zeros under the requested month's name — a mistyped year (2036 for 2026) downloaded as a
 // spreadsheet that looks like a quiet period rather than like a mistake.
 if(first>localDate(timezone))throw Object.assign(new Error('الفترة دي لسه ما بدأتش؛ مفيش مبيعات مؤكدة تتقرأ منها. راجع الشهر أو السنة.'),{statusCode:400});
 const last=month?`${period}-${String(new Date(Date.UTC(year,month,0)).getUTCDate()).padStart(2,'0')}`:`${period}-12-31`;
 return {start:dayBounds(first,timezone).start,end:dayBounds(last,timezone).end};
}

/** Confirmed invoices only. Later line corrections revise the original sale's period. */
export function salesPeriodReport(store:Store,timezone:string,period:string):SalesPeriodReport {
 const {start,end}=bounds(period,timezone),limit=50000;
 store.db.exec('BEGIN');
 try{
  const lines=store.all(`SELECT s.created_at AS createdAt,s.customer_id AS customerId,c.name AS customerName,
    l.product_id AS productId,l.product_name AS productName,l.unit,l.unit_size AS unitSize,l.milli_qty AS qty,l.line_piasters AS amount
    FROM office_sales_net_v1 s JOIN office_sales_lines_net_v1 l ON l.sale_id=s.id JOIN customers c ON c.id=s.customer_id
    WHERE s.created_at>=? AND s.created_at<? AND l.milli_qty>0 ORDER BY s.created_at,s.id,l.id LIMIT ?`,start,end,limit+1);
  if(lines.length>limit)throw Object.assign(new Error('التقرير أكبر من الحد الآمن؛ اختار شهرًا بدل السنة أو تواصل مع المسؤول.'),{statusCode:413});
  const repRows=store.all(`SELECT CASE WHEN a.sale_id IS NOT NULL THEN a.rep_id ELSE o.user_id END AS repId,
    u.name AS name,u.active AS active,COUNT(*) AS count,SUM(s.total_piasters) AS amount
    FROM office_sales_net_v1 s LEFT JOIN office_sale_rep_v1 a ON a.sale_id=s.id LEFT JOIN orders o ON o.id=s.order_id
    LEFT JOIN users u ON u.id=CASE WHEN a.sale_id IS NOT NULL THEN a.rep_id ELSE o.user_id END AND u.role='rep'
    WHERE s.created_at>=? AND s.created_at<? GROUP BY repId,u.name,u.active`,start,end);
  store.db.exec('COMMIT');
  const grouped=new Map<string,{month:string;customerId:string;customerName:string;productId:string;productName:string;unit:string;unitSize:string;qty:number;amount:number}>();
  for(const l of lines){
   const month=localDate(timezone,Number(l.createdAt)).slice(0,7),key=JSON.stringify([month,l.customerId,l.productId,l.productName,l.unit,l.unitSize]);
   let row=grouped.get(key);if(!row){row={month,customerId:String(l.customerId),customerName:String(l.customerName),productId:String(l.productId),productName:String(l.productName),unit:String(l.unit),unitSize:String(l.unitSize),qty:0,amount:0};grouped.set(key,row);}
   row.qty+=Number(l.qty);row.amount+=Number(l.amount);
   if(!Number.isSafeInteger(row.qty)||!Number.isSafeInteger(row.amount))throw new Error('الأرقام أكبر من الحد الآمن للتقرير.');
  }
  const items=[...grouped.values()].sort((a,b)=>a.month.localeCompare(b.month)||a.customerName.localeCompare(b.customerName,'ar')||a.customerId.localeCompare(b.customerId)||a.productName.localeCompare(b.productName,'ar')||a.productId.localeCompare(b.productId)).map(x=>({...x,qty:x.qty/1000,amount:x.amount/100}));
  let unassigned=0,total=0;const reps:SalesPeriodRep[]=[];
  for(const r of repRows){const amount=Number(r.amount);if(!Number.isSafeInteger(amount)||!Number.isSafeInteger(total+amount))throw new Error('الأرقام أكبر من الحد الآمن للتقرير.');total+=amount;
   if(!r.repId||!r.name){unassigned+=amount;continue;}
   reps.push({id:String(r.repId),name:`${String(r.name)}${Number(r.active)===0?' (مفصول)':''}`,amount:amount/100,count:Number(r.count)});
  }
  reps.sort((a,b)=>b.amount-a.amount||a.name.localeCompare(b.name,'ar')||a.id.localeCompare(b.id));
  return {period,timezone,generatedAt:Date.now(),total:total/100,unassignedTotal:unassigned/100,items,reps};
 }catch(error){try{store.db.exec('ROLLBACK');}catch{}throw error;}
}

/**
 * Text is stored as text (never formulas); quantities retain their own units.
 *
 * Three tables, three sheets. They answer three separate questions and share no columns, so one
 * sheet forced them into one column layout: «رقم المهندس» sat above «العميل», a heading row landed
 * mid-table, and every figure below row 1 appeared to belong to the wrong column. Each sheet now
 * carries its own headings in its own row 1, with the period and the totals repeated on the first
 * one so a sheet that gets printed or forwarded alone still says what it is.
 */
export function salesPeriodXlsx(report:SalesPeriodReport):Buffer {
 const summary:CellValue[][]=[
  ['تقرير المبيعات المؤكدة'],
  [],
  ['الفترة',report.period],
  ['المنطقة الزمنية',report.timezone],
  ['تاريخ الإنشاء (UTC)',new Date(report.generatedAt).toISOString()],
  [],
  ['إجمالي صافي المبيعات (ج.م)',report.total],
  ['قيمة غير منسوبة أو لحساب محذوف (ج.م)',report.unassignedTotal],
  [],
  ['ملاحظات'],
  ['صافي وقت إنشاء التقرير؛ يشمل التصحيحات اللاحقة على فواتير الفترة.'],
  ['الطلبيات غير المفوترة والدفعات ليست مبيعات.'],
  ['الأسماء الحالية للعملاء والمهندسين؛ الحساب المتوقف يظهر (مفصول).'],
  ['البيع غير المنسوب أو لحساب محذوف خارج ترتيب المهندسين.'],
 ];

 const reps:CellValue[][]=[
  ['المهندس','عدد الفواتير','قيمة البيع (ج.م)','رقم المهندس'],
  ...report.reps.map((r):CellValue[]=>[r.name,r.count,r.amount,r.id]),
 ];
 /* The ranking is expressed by row order here; the number means nothing on its own. */
 if(report.reps.length)reps.push([], ['الترتيب من الأعلى مبيعًا إلى الأقل.']);

 const items:CellValue[][]=[
  ['الشهر','العميل','رقم العميل','الصنف','الوحدة','حجم العبوة','الكمية','القيمة (ج.م)','رقم الصنف'],
  ...report.items.map((i):CellValue[]=>[i.month,i.customerName,i.customerId,i.productName,i.unit,i.unitSize,i.qty,i.amount,i.productId]),
 ];

 return buildXlsx([
  {name:'الملخص',rows:summary,headerRows:0,widths:[46,30]},
  {name:'المهندسون',rows:reps,headerRows:1,widths:[36,16,20,38]},
  {name:'الأصناف',rows:items,headerRows:1,widths:[12,28,38,26,12,14,12,18,38]},
 ]);
}
