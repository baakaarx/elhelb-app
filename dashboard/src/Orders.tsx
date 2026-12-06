import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, post } from './api';
import { dateTimeText } from './dates';
import { recommendationQty } from './quantity';
import { formatNumber } from './session';

interface OrderLine { productId:string;productName:string;unit:string;unitSize:string;qty:number;notes:string }
interface OrderRow {
  id:string;customerName:string;customerPhone:string;customerActive:boolean;repName:string;repColor:string;
  status:'draft'|'sent'|'priced';sold:boolean;notes:string;recommendation:string;sentAt:number|null;recordedOffline:boolean;lines:OrderLine[];
  /** Taken out of the queue by a manager: the customer changed his mind, or it went to the wrong one. */
  cancelled:boolean;cancelReason:string;cancelledAt:number|null;
}
type Filter='sent'|'all';

/** Recommendations are read-only: only sales invoices may contain prices. */
export default function Orders({timezone,version,onInvoice,onCancelled}:{timezone?:string;version:number;onInvoice:(orderId:string)=>void;onCancelled?:(orderId:string)=>void}) {
  const [filter,setFilter]=useState<Filter>('sent'),[offset,setOffset]=useState(0);
  const [searchInput,setSearchInput]=useState(''),[search,setSearch]=useState('');
  const [collapsed,setCollapsed]=useState(false),[showAll,setShowAll]=useState(false);
  const [result,setResult]=useState<{key:string;orders:OrderRow[];hasMore:boolean}|null>(null),[loading,setLoading]=useState(true),[error,setError]=useState('');
  const key=`${filter}:${offset}:${search}`,currentKey=useRef(key);currentKey.current=key;
  const ready=result?.key===key, orders=ready?result.orders:[];
  const requestId=useRef(0),pageSize=100;
  const load=useCallback(async()=>{
    const request=++requestId.current;setError('');setLoading(true);setResult(null);
    try {const data=await api<{orders:OrderRow[];hasMore:boolean}>(`/api/orders?${filter==='sent'?'status=sent&':''}limit=${pageSize}&offset=${offset}&q=${encodeURIComponent(search)}`);
      if(request===requestId.current&&currentKey.current===key)setResult({key,orders:data.orders,hasMore:data.hasMore});}
    catch(e){if(request===requestId.current&&currentKey.current===key)setError(e instanceof ApiError&&e.message?e.message:'تعذر تحميل الطلبيات.');}
    finally{if(request===requestId.current&&currentKey.current===key)setLoading(false);}
  },[filter,offset,search]);
  useEffect(()=>{void load();return()=>{requestId.current++;};},[load,version]);
  /**
   * Take a waiting order out of the queue.
   *
   * The queue only emptied by invoicing, so an order the customer cancelled stayed in it — and in
   * the «مستنية فاتورة» tab count and the daily alert — forever. The reason is asked for because
   * the server keeps it beside the manager who signed it: «العميل غيّر رأيه» and «اتبعتت لعميل
   * غلط» are the two things a later audit needs to tell apart.
   */
  const [cancelBusy,setCancelBusy]=useState('');
  async function cancel(order:OrderRow) {
    const reason=window.prompt(`سبب إلغاء طلبية ${order.customerName}؟\n\nالطلبية مش هتتسجل لها فاتورة، وهتفضل في السجل باسم اللي ألغاها.`,'');
    if(reason===null)return;
    const text=reason.trim();
    if(text.length<5){setError('سبب الإلغاء لازم ٥ أحرف على الأقل — الطلبية مكانتش هتتسجل.');return;}
    setCancelBusy(order.id);setError('');
    try{await post(`/api/orders/${encodeURIComponent(order.id)}/cancel`,{reason:text});onCancelled?.(order.id);}
    catch(e){setError(e instanceof ApiError&&e.message?e.message:'تعذر إلغاء الطلبية.');}
    finally{setCancelBusy('');void load();}
  }
  return <section className="panel orders-panel">
    <h2 className="panel-title">الطلبيات</h2>
    <p className="muted small">توصيات المهندسين بالأصناف والكميات فقط. فريق المبيعات يحدد الأسعار عند تسجيل الفاتورة.</p>
    <div className="tabs" role="tablist">{([{id:'sent',label:'مستنية فاتورة'},{id:'all',label:'الكل'}] as const).map(item=><button key={item.id} type="button" role="tab" aria-selected={filter===item.id} className={filter===item.id?'tab active':'tab'} onClick={()=>{if(filter!==item.id){setOffset(0);setLoading(true);setFilter(item.id);}}}>{item.label}</button>)}</div>
    <form className="list-tools" onSubmit={e=>{e.preventDefault();setOffset(0);setSearch(searchInput.trim());setCollapsed(false);setShowAll(false);}}><label className="field list-search"><span>بحث في الطلبيات</span><input type="search" maxLength={120} value={searchInput} onChange={e=>setSearchInput(e.target.value)} placeholder="العميل أو المهندس أو الصنف" /></label><button className="btn ghost sm">بحث</button><button type="button" className="btn ghost sm" aria-expanded={!collapsed} onClick={()=>setCollapsed(v=>!v)}>{collapsed?'فتح القائمة':'طي القائمة'}</button></form>
    {error&&<div><p className="error" role="alert">{error}</p><button className="btn ghost sm" disabled={loading} onClick={()=>void load()}>حاول تاني</button></div>}
    {!ready&&!error?<p className="empty">جارٍ تحميل الطلبيات…</p>:!ready?null:orders.length===0?<p className="empty">{search?'لا توجد طلبيات مطابقة للبحث.':filter==='sent'?'مفيش طلبية مستنية فاتورة حاليًا.':'مفيش طلبيات مسجلة لحد دلوقتي.'}</p>:<div hidden={collapsed}><p className="muted small">{formatNumber(orders.length)} طلبية في الصفحة{orders.length>10&&!showAll?' · المعروض ١٠':''}</p><div className="order-cards">
      {(showAll?orders:orders.slice(0,10)).map(order=><article className="order-card" key={order.id}>
        <div className="order-card-head"><div><strong>{order.customerName}</strong>{order.customerPhone&&<small> · {order.customerPhone}</small>}</div><span className={order.sold?'pill ok':order.cancelled?'pill':'pill warn'}>{order.sold?'اتسجلت لها فاتورة':order.cancelled?'ملغية':'مستنية فاتورة'}</span></div>
        {!order.customerActive && !order.sold && <p className="notice">العميل موقوف؛ لا يمكن تسجيل فاتورة للطلبية حتى يعيد المكتب تفعيله.</p>}
        <p className="muted small">المهندس: {order.repName} · {order.sentAt?dateTimeText(order.sentAt,timezone):'—'}{order.recordedOffline?' · اتبعتت بعد رجوع الشبكة':''}</p>
        {order.recommendation?<p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}><strong>ترشيح المهندس:</strong> {order.recommendation}</p>:<ul>{order.lines.map(line=><li key={line.productId}><strong>{line.productName}</strong> · ترشيح {recommendationQty(line.qty)} {line.unit} {line.unitSize}{line.notes?` · ${line.notes}`:''}</li>)}</ul>}
        {order.notes&&<p className="muted small">ملاحظة المهندس: {order.notes}</p>}
        {order.cancelled&&<p className="notice">اتلغت{order.cancelledAt?` في ${dateTimeText(order.cancelledAt,timezone)}`:''}{order.cancelReason?` — ${order.cancelReason}`:''}. مش هتتسجل لها فاتورة؛ لو العميل رجع في كلامه اعمل طلبية جديدة.</p>}
        {!order.sold&&!order.cancelled&&<div className="confirm-pair"><button type="button" className="btn primary sm" disabled={!order.customerActive} onClick={()=>onInvoice(order.id)}>تسجيل فاتورة للطلبية</button>
          <button type="button" className="btn ghost sm" disabled={!!cancelBusy} onClick={()=>void cancel(order)}>{cancelBusy===order.id?'جارٍ الإلغاء…':'إلغاء الطلبية'}</button></div>}
      </article>)}
    </div>{orders.length>10&&<button type="button" className="btn ghost sm list-more" onClick={()=>setShowAll(v=>!v)}>{showAll?'عرض أقل':'عرض كل طلبات الصفحة'}</button>}</div>}
    {ready&&(offset>0||result.hasMore)&&<div className="confirm-pair" aria-label="صفحات الطلبيات"><button className="btn ghost sm" disabled={loading||offset===0} onClick={()=>{setLoading(true);setOffset(Math.max(0,offset-pageSize));}}>السابق</button><span className="muted small">صفحة {formatNumber(Math.floor(offset/pageSize)+1)}</span><button className="btn ghost sm" disabled={loading||!result.hasMore} onClick={()=>{setLoading(true);setOffset(offset+pageSize);}}>التالي</button></div>}
    <p className="muted small">زر تسجيل الفاتورة يفتح مراجعة الطلبية في المبيعات؛ الخصم يتم عند تأكيد الفاتورة فقط.</p>
  </section>;
}
