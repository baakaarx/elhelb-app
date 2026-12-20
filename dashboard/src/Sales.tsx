import { useReveal } from './useReveal';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, postSaved } from './api';
import { dateTimeText } from './dates';
import { hasInputPrecision, normalizeDecimal, ungroupPrice } from './decimal';
import { recommendationQty } from './quantity';
import { formatNumber } from './session';
import Products from './Products';
import SearchableList, { matchesSearch } from './SearchableList';
import InvoiceSearch from './InvoiceSearch';
import SaleInvoice, {type Detail} from './SaleInvoice';
import SaleCorrection, {type CorrectionPayload} from './SaleCorrection';
import SalesPeriodExport from './SalesPeriodExport';

type Customer = { id:string;name:string;phone:string;priceTierId:string|null;hasOpening:number };
type Product = { id:string;name:string;unit:string;unitSize:string };
type OrderLine = {productId:string;name:string;qty:number;price:number|null;unit:string;unitSize:string;notes:string};
type Options = {customers:Customer[];statementCustomers:{id:string;name:string;phone:string;active:number}[];products:Product[];warehouses:{id:string;name:string}[];reps:{id:string;name:string;region:string}[];prices:{productId:string;tierId:string;price:number}[];tiers:{id:string;name:string;active:number}[];orders:{id:string;customerId:string;customerName:string;priceTierId:string|null;status:'sent'|'priced';notes:string;recommendation:string;total:number|null;sentAt:number;pricedAt:number|null;repName:string;lines:OrderLine[]}[]};
type Report = {count:number;sales:number;collected:number;due:number;credit:number;creditors:{id:string;name:string;credit:number}[];debtors:{id:string;name:string;phone:string;due:number}[];latest:{id:string;invoiceNumber:number;orderId:string|null;customerName:string;warehouseName:string;total:number;paid:number;createdAt:number;corrected:number}[];payments:{customerName:string;amount:number;createdAt:number;corrected:number;method?:string|null}[];soldItems:{name:string;unit:string;unitSize:string;qty:number;amount:number}[];stock:{warehouseId:string;warehouseName:string;productId:string;productName:string;unit:string;unitSize:string;qty:number|null}[]};
type Statement={customer:{name:string;phone:string};opening:{amount:number;actorName:string;createdAt:number}|null;balance:number;due:number;credit:number;moreSales:boolean;moreReceipts:boolean;salesOffset:number;receiptsOffset:number;sales:{id:string;invoiceNumber:number;total:number;paid:number;warehouseName:string;actorName:string;repName:string;repSource:string;repDeleted:number;createdAt:number;corrected:boolean;lines:{name:string;unit:string;unitSize:string;qty:number;price:number;amount:number}[]}[];receipts:{id:string;amount:number;actorName:string;createdAt:number;corrected:boolean;method?:string|null}[]};
type OptionList='customers'|'statementCustomers'|'products'|'warehouses'|'reps'|'orders';
type OptionPage={offset:number;total:number;hasMore:boolean};
type Line = {key:string;productId:string;qty:string;price:string;priceEdited:boolean};
const emptyLine=():Line=>({key:crypto.randomUUID(),productId:'',qty:'',price:'',priceEdited:false});
const parse = (text:string) => {const s=normalizeDecimal(text);return /^\d+(\.\d+)?$/.test(s)?Number(s):NaN;};
const parsePrice=(text:string)=>{const normalized=ungroupPrice(text);return normalized ? parse(normalized) : NaN;};
const qtyText=(n:number)=>n.toLocaleString('ar-EG',{maximumFractionDigits:3});
const cash=(n:number)=>`${n.toLocaleString('ar-EG',{maximumFractionDigits:2})} ج.م`;
const err=(e:unknown)=>e instanceof Error?e.message:'حصل خطأ. حاول تاني.';

/**
 * `opening-correction` is its own kind because it seals on its own route.
 *
 * A debt correction is not an opening and not an invoice correction: it has a separate cancel fence
 * (`/corrections/opening/settle-rejection`) that writes `cancelled_debt_corrections_v1`. Sealing it
 * through the opening route would have recorded the cancellation where nothing looks for it.
 */
type Pending = {path:string; body:unknown; kind:'sale'|'receipt'|'opening'|'correction'|'opening-correction'};
export default function Sales({timezone,userId,ordersVersion,requestedOrderId,onOrderRequestHandled}:{timezone?:string;userId:string;ordersVersion:number;requestedOrderId?:string|null;onOrderRequestHandled?:()=>void}) {
  const pendingKey=`mandoub.sales.pending.${userId}`;
  const operationPanel=useReveal<HTMLDivElement>();
  const errorPanel=useReveal<HTMLParagraphElement>();
  // Keep unreadable data as a blocker, rather than treating it as no pending operation.
  const [pendingRaw,setPendingRaw]=useState<string|null>(()=>{try{return localStorage.getItem(pendingKey);}catch{return 'unreadable';}});
  let pending:Pending|null=null;
  try {
    if (pendingRaw !== null) {
      const value=JSON.parse(pendingRaw);
      const paths:Record<string,string>={sale:'/api/sales',receipt:'/api/sales/receipts',opening:'/api/sales/opening'};
      // A debt correction is validated against its own route prefix; without this entry a saved
      // correction was rejected on reload and the screen said the pending data was unreadable.
      const isOpeningCorrection=value?.kind==='opening-correction' && typeof value.path==='string' && /^\/api\/sales\/corrections\/opening\/[A-Za-z0-9_-]+$/.test(value.path);
      const validPath=isOpeningCorrection || (typeof value?.kind==='string' && typeof value.path==='string' && (paths[value.kind]===value.path || (value.kind==='correction' && /^\/api\/sales\/corrections\/(sale|receipt)\/[^/]+$/.test(value.path))));
      if(!validPath || !value.body || typeof value.body!=='object' || typeof value.body.id!=='string' || !value.body.id) throw Error();
      pending=value as Pending;
    }
  } catch { /* Fail closed until the saved operation is checked. */ }
  const sending=useRef(false);
  const [view,setView]=useState<'summary'|'prices'|'advanced'>('summary');
  const [options,setOptions]=useState<Options|null>(null), [report,setReport]=useState<Report|null>(null);
  const [loading,setLoading]=useState(true),[error,setError]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState(false);
  const showError=(text:string)=>{setError(text);errorPanel.reveal();};
  const [needsRefresh,setNeedsRefresh]=useState(false);
  const [review,setReview]=useState<'sale'|'receipt'|'opening'|null>(null);
  const handleStockFailure=(e:unknown)=>{
    if(!(e instanceof ApiError) || !['SHORT','NO_OPENING','PRODUCT_CHANGED','ORDER_PRODUCT_CHANGED'].includes(e.code ?? '')) return false;
    setReview(null);setNeedsRefresh(true);
    showError(`${e.message} الفاتورة لم تُحفظ ولم يُخصم أي صنف. حدّث الأرصدة ثم راجع الفاتورة مرة أخرى.`);
    return true;
  };
  const [showSale,setShowSale]=useState(false),[mode,setMode]=useState<'direct'|'order'>('direct');
  const [repChoice,setRepChoice]=useState('');
  const [customerId,setCustomerId]=useState(''),[warehouseId,setWarehouseId]=useState(''),[orderId,setOrderId]=useState(''),[paid,setPaid]=useState(''),[lines,setLines]=useState<Line[]>([emptyLine()]);
  const selectedProductIdsRef=useRef<string[]>([]);
  const [receiptCustomer,setReceiptCustomer]=useState(''),[receiptAmount,setReceiptAmount]=useState('');
  // How the money arrived, and whether it is an advance for a customer who owes nothing yet.
  const [receiptMethod,setReceiptMethod]=useState<''|'cash'|'transfer'|'cheque'>(''),[receiptAdvance,setReceiptAdvance]=useState(false);
  const [openingCustomer,setOpeningCustomer]=useState(''),[openingAmount,setOpeningAmount]=useState('');
  const [statementSearch,setStatementSearch]=useState('');
  const [statementCustomer,setStatementCustomer]=useState(''),[statement,setStatement]=useState<Statement|null>(null),[statementBusy,setStatementBusy]=useState(false);
  const salesRequest=useRef(0);
  // Every cross-tab pending change invalidates reads started before that change.
  const refreshVersion=useRef(0);
  const refreshIsCurrent=(version:number)=>{
    try { return version===refreshVersion.current && localStorage.getItem(pendingKey)===null; }
    catch { return false; }
  };
  const statementRequest=useRef(0),currentStatementCustomer=useRef(statementCustomer);currentStatementCustomer.current=statementCustomer;
  const [detail,setDetail]=useState<Detail|null>(null),[detailMode,setDetailMode]=useState<'invoice'|'correction'|'return'|null>(null);
  const [ordersCheckedVersion,setOrdersCheckedVersion]=useState(ordersVersion);
  const requestedOrderLookup=useRef('');
  const [priceProduct,setPriceProduct]=useState(''),[priceTier,setPriceTier]=useState(''),[priceInput,setPriceInput]=useState('');
  selectedProductIdsRef.current=[priceProduct,...lines.map(line=>line.productId)].filter(Boolean);
  // Filtering the choices never clears a selected value or an in-progress amount/price draft.
  const [choiceSearch,setChoiceSearch]=useState<Record<string,string>>({});
  const [optionPages,setOptionPages]=useState<Partial<Record<OptionList,OptionPage>>>({});
  const optionPagesRef=useRef(optionPages);optionPagesRef.current=optionPages;
  const optionQueries=useRef<Partial<Record<OptionList,string>>>({});
  const optionRequests=useRef<Partial<Record<OptionList,number>>>({});
  const optionTimers=useRef<Record<string,ReturnType<typeof setTimeout>>>({});
  const choice = (key:string) => choiceSearch[key] ?? '';
  const optionListForChoice=(key:string):OptionList|null=>key==='saleCustomer'||key==='opening'||key==='receipt'?'customers':key==='statementCustomer'?'statementCustomers':key==='order'?'orders':key==='priceProduct'||key.startsWith('product:')?'products':key==='warehouse'?'warehouses':key==='rep'?'reps':null;
  const selectedOptionIds=(list:OptionList)=>list==='customers'?[customerId,openingCustomer,receiptCustomer]:list==='statementCustomers'?[statementCustomer]:list==='products'?[priceProduct,...lines.map(line=>line.productId)]:list==='orders'?[orderId]:list==='warehouses'?[warehouseId]:[repChoice];
  const loadOptionPage=async(key:string,query:string,append=false)=>{
    const list=optionListForChoice(key);
    if(!list)return;
    const sameQuery=optionQueries.current[list]===query;
    const offset=append&&sameQuery?(optionPagesRef.current[list]?.offset??0):0;
    const request=(optionRequests.current[list]??0)+1;optionRequests.current[list]=request;
    optionQueries.current[list]=query;
    try{
      const page=await api<{items:Array<{id:string}>;total:number;offset:number;hasMore:boolean}>(`/api/sales/options/${list}?q=${encodeURIComponent(query)}&offset=${offset}`);
      if(optionRequests.current[list]!==request)return;
      const selected=new Set(selectedOptionIds(list).filter(Boolean));
      setOptions(previous=>{
        if(!previous)return previous;
        const existing=previous[list] as Array<{id:string}>;
        const rows=append&&sameQuery?[...existing,...page.items]:[...existing.filter(item=>selected.has(item.id)),...page.items];
        const unique=[...new Map(rows.map(item=>[item.id,item])).values()];
        return {...previous,[list]:unique} as Options;
      });
      const next={offset:offset+page.items.length,total:page.total,hasMore:page.hasMore};
      optionPagesRef.current={...optionPagesRef.current,[list]:next};
      setOptionPages(previous=>({...previous,[list]:next}));
    }catch(error){showError(err(error));}
  };
  const scheduleOptionSearch=(key:string,value:string)=>{
    const list=optionListForChoice(key);if(!list)return;
    clearTimeout(optionTimers.current[key]);
    optionTimers.current[key]=setTimeout(()=>{void loadOptionPage(key,value);},250);
  };
  useEffect(()=>()=>{Object.values(optionTimers.current).forEach(clearTimeout);for(const list of ['customers','statementCustomers','products','warehouses','reps','orders'] as OptionList[])optionRequests.current[list]=(optionRequests.current[list]??0)+1;},[]);
  const choiceField = (key:string,label:string) => {
    const list=optionListForChoice(key);
    return <><label className="field"><span>{label}</span><input type="search" value={choice(key)} onChange={e=>{const value=e.target.value;setChoiceSearch(previous=>({...previous,[key]:value}));scheduleOptionSearch(key,value);}} placeholder="اكتب للبحث" />{choice(key)&&<small className="muted">الاختيار المحدد يظل ظاهرًا حتى لو لم يطابق التصفية.</small>}</label>{list&&optionQueries.current[list]===choice(key)&&optionPages[list]?.hasMore&&<button type="button" className="btn ghost sm" onClick={()=>void loadOptionPage(key,choice(key),true)}>تحميل نتائج إضافية ({optionPages[list]?.total-optionPages[list]?.offset})</button>}</>;
  };
  const saleRequest=useRef(''),receiptRequest=useRef(''),openingRequest=useRef('');
  const load=useCallback(async()=>{
    const request=++salesRequest.current, version=refreshVersion.current;
    statementRequest.current++;setStatementBusy(false);setStatement(null);setLoading(true);
    try {
      const [o,r]=await Promise.all([api<Options>('/api/sales/options'),api<Report>('/api/sales/overview')]);
      const productsById=new Map(o.products.map(product=>[product.id,product]));
      const requestedProductIds=new Set<string>();
      while(request===salesRequest.current){
        const missingIds=[...new Set(selectedProductIdsRef.current)].filter(id=>!productsById.has(id)&&!requestedProductIds.has(id));
        if(!missingIds.length)break;
        missingIds.forEach(id=>requestedProductIds.add(id));
        const pages=await Promise.all(missingIds.map(id=>api<{items:Product[]}>(`/api/sales/options/products?q=${encodeURIComponent(id)}`)));
        if(request!==salesRequest.current)return;
        pages.forEach((page,index)=>page.items.filter(product=>product.id===missingIds[index]).forEach(product=>productsById.set(product.id,product)));
      }
      if(request===salesRequest.current){
        if(!refreshIsCurrent(version)){setNeedsRefresh(true);return;}
        setOptions({...o,products:[...productsById.values()]});setReport(r);setNeedsRefresh(false);setError('');
          optionPagesRef.current={};optionQueries.current={};setOptionPages({});
      }
    } catch(e){if(request===salesRequest.current){setNeedsRefresh(true);showError(err(e));}}
    finally{if(request===salesRequest.current)setLoading(false);}
  },[pendingKey]);
  useEffect(()=>{void load();return()=>{statementRequest.current++;salesRequest.current++;};},[load]);
  // Don't replace options under an open draft or review. Apply socket updates once it is safe.
  useEffect(()=>{if(ordersVersion===ordersCheckedVersion||busy||loading||pendingRaw!==null||needsRefresh||review||detailMode||showSale||statementBusy||statement||view!=='summary')return;setOrdersCheckedVersion(ordersVersion);void load();},[ordersVersion,ordersCheckedVersion,busy,loading,pendingRaw,needsRefresh,review,detailMode,showSale,statementBusy,statement,view,load]);
  const selectedOrder=options?.orders.find(o=>o.id===orderId);
  const currentLines = lines.map(l=>({qty:parse(l.qty),price:parsePrice(l.price)}));
  const validLines=currentLines.length>0 && currentLines.every((l,i)=>Number.isFinite(l.qty)&&l.qty>0&&l.qty<=100_000&&hasInputPrecision(lines[i].qty,3)&&Number.isFinite(l.price)&&l.price>=0&&l.price<=1_000_000_000&&hasInputPrecision(ungroupPrice(lines[i].price),2));
  const total=validLines?currentLines.reduce((sum,l)=>sum+Number((BigInt(Math.round(l.qty*1000))*BigInt(Math.round(l.price*100))+500n)/1000n),0)/100:0;
  const selectedProducts=lines.map(l=>l.productId).filter(Boolean);
  const duplicateProducts=new Set(selectedProducts).size!==selectedProducts.length;
  const paidValue=parse(paid);
  const changeLine=(key:string, patch:Partial<Line>)=>{saleRequest.current='';setLines(prev=>prev.map(line=>line.key===key?{...line,...patch}:line));};
  const suggested=(productId:string,customer:string,tierOverride?:string|null)=>{const tier=tierOverride??options?.customers.find(c=>c.id===customer)?.priceTierId??(selectedOrder?.customerId===customer?selectedOrder.priceTierId:undefined);const value=options?.prices.find(p=>p.productId===productId&&p.tierId===tier)?.price;return value===undefined?'':String(value);};
  // A link from the order card opens only the exact still-pending order. Never replace a
  // saved uncertain operation or use stale options when another office already invoiced it.
  useEffect(()=>{
    if(!requestedOrderId) return;
    if(pendingRaw!==null){onOrderRequestHandled?.();return;}
    if(!options || !report || loading || needsRefresh || busy) return;
    const order=options.orders.find(o=>o.id===requestedOrderId);
    if(!order&&requestedOrderLookup.current!==requestedOrderId){
      requestedOrderLookup.current=requestedOrderId;
      void loadOptionPage('order',requestedOrderId);
      return;
    }
    onOrderRequestHandled?.();
    if(!order){showError('الطلبية لم تعد متاحة للفاتورة. قد تكون اتسجلت لها فاتورة أو العميل موقوف؛ راجع الطلبيات وحدّث البيانات.');return;}
    const tier=options.customers.find(c=>c.id===order.customerId)?.priceTierId??order.priceTierId;
    setMode('order');setOrderId(order.id);setCustomerId(order.customerId);setShowSale(true);setView('summary');
    setLines(!order.recommendation?order.lines.map(l=>({key:l.productId,productId:l.productId,qty:String(l.qty),price:String(options.prices.find(p=>p.productId===l.productId&&p.tierId===tier)?.price??''),priceEdited:false})):[emptyLine()]);
    saleRequest.current='';
  },[requestedOrderId,options,report,loading,needsRefresh,pendingRaw,busy,onOrderRequestHandled]);
  const refreshAfter=async(success:string)=>{
    const request=++salesRequest.current, version=refreshVersion.current;
    setLoading(false);statementRequest.current++;setStatementBusy(false);setStatement(null);setMessage(success);
    try {
      const [o,r]=await Promise.all([api<Options>('/api/sales/options'),api<Report>('/api/sales/overview')]);
      if(request===salesRequest.current){
        if(!refreshIsCurrent(version)){setNeedsRefresh(true);return;}
        setOptions(o);setReport(r);setNeedsRefresh(false);
          optionPagesRef.current={};optionQueries.current={};setOptionPages({});
      }
    } catch{if(request===salesRequest.current){setNeedsRefresh(true);showError(`${success} لكن الشاشة ما اتحدّثتش. لازم تحدّث الأرقام قبل عملية جديدة.`);}}
  };
  // Tabs on the same device share a single durable pending operation. Web Locks serializes
  // the read/write across tabs where supported; storage events also block other open tabs.
  useEffect(()=>{const sync=(event:StorageEvent)=>{if(event.key!==pendingKey)return;refreshVersion.current++;setPendingRaw(event.newValue);if(event.newValue===null)setNeedsRefresh(true);};window.addEventListener('storage',sync);return()=>window.removeEventListener('storage',sync);},[pendingKey]);
  async function sendOperation(operation:Pending) {
    if (sending.current) throw new Error('العملية لسه بتتحفظ.');
    if(!navigator.locks) throw new Error('المتصفح لا يدعم حماية العمليات بين التبويبات. افتح النظام بمتصفح حديث واتصال آمن.');
    sending.current=true;
    const run=async()=>{
      const raw=localStorage.getItem(pendingKey);
      if(raw !== null && raw!==JSON.stringify(operation)) {
        setPendingRaw(raw);
        throw new Error('في عملية معلقة على الجهاز. لازم تتأكد منها الأول.');
      }
      try {
        localStorage.setItem(pendingKey,JSON.stringify(operation));
        setPendingRaw(JSON.stringify(operation));operationPanel.reveal();
        let result:unknown;
        try { result = await postSaved(operation.path,operation.body); }
        catch (error) {
          if (error instanceof SyntaxError) throw new ApiError('رد السيرفر غير واضح؛ لم نتأكد من الحفظ. أعد التأكيد بنفس الطلب ولا تسجل العملية مرة أخرى.', 0, 'UNCERTAIN_RESPONSE');
          throw error;
        }
        // A proxy, outdated server or malformed response can answer 200 without confirming the
        // write. Keep the exact request for idempotent retry rather than claiming it was saved.
        if (!result || typeof result !== 'object' || (result as {ok?:unknown}).ok !== true || typeof (result as {duplicate?:unknown}).duplicate !== 'boolean' || (result as {requestId?:unknown}).requestId !== (operation.body as {id:string}).id) {
          throw new ApiError('تعذر التأكد من حفظ العملية. أعد التأكيد بنفس الطلب ولا تسجلها مرة أخرى.', 0, 'UNCERTAIN_RESPONSE');
        }
        localStorage.removeItem(pendingKey);setPendingRaw(null);
      } catch(e) {
        // A first 4xx may come from a proxy that still forwards the original request. Release
        // invoices, receipts, opening balances and corrections only after fencing the matching ID. A fence
        // whose reply was lost can be confirmed again on an explicit retry.
        const rejection=e instanceof ApiError && e.status>=400 && e.status<500 && ![401,403,408,429].includes(e.status) && e.code!=='REQUEST_CONFLICT';
        if(rejection && (raw===null || (e instanceof ApiError && e.code==='REQUEST_CANCELLED'))) {
          const kind=operation.kind;
          let sealed=false;
          try {
            const id=(operation.body as {id:string}).id;
            const path=kind==='sale'?'/api/sales/settle-rejection':kind==='receipt'?'/api/sales/receipts/settle-rejection':kind==='opening'?'/api/sales/opening/settle-rejection':kind==='opening-correction'?'/api/sales/corrections/opening/settle-rejection':'/api/sales/corrections/settle-rejection';
            const confirmation=await postSaved<{ok?:unknown;state?:unknown;requestId?:unknown}>(path,{id});
            sealed=confirmation?.ok===true && confirmation.state==='cancelled' && confirmation.requestId===id;
          } catch { /* no proof: preserve the request */ }
          if(!sealed) throw new ApiError('لم نتأكد من نتيجة العملية. قد تكون اتحفظت أو تصل متأخرة؛ راجع المسؤول ولا تسجلها مرة أخرى أو تمسح بيانات المتصفح.',0,'RETRY_RESULT_UNCERTAIN');
          localStorage.removeItem(pendingKey);setPendingRaw(null);
          if(kind==='sale')saleRequest.current='';else if(kind==='receipt')receiptRequest.current='';else if(kind==='opening')openingRequest.current='';
          if(raw!==null){
            setNeedsRefresh(true);
            if(kind==='correction'){setDetail(null);setDetailMode(null);}
            const message=kind==='sale'?'اتأكدنا إن الفاتورة اتوقفت قبل الحفظ. حدّث الأرقام قبل تسجيل فاتورة أخرى.':kind==='receipt'?'اتأكدنا إن الدفعة اتوقفت قبل الحفظ. حدّث الأرقام قبل تسجيل دفعة أخرى.':kind==='opening'?'اتأكدنا إن المديونية القديمة اتوقفت قبل الحفظ. حدّث الأرقام قبل تسجيل مديونية أخرى.':'اتأكدنا إن التصحيح اتوقف قبل الحفظ. حدّث الأرقام قبل تسجيل تصحيح آخر.';
            throw new ApiError(message,409,kind==='sale'?'SALE_SAFELY_CANCELLED':kind==='receipt'?'RECEIPT_SAFELY_CANCELLED':kind==='opening'?'OPENING_SAFELY_CANCELLED':'CORRECTION_SAFELY_CANCELLED');
          }
          throw e;
        }
        // A rejection of a retry does not settle an earlier request still in transit. Preserve
        // the exact request across reloads and never tell the operator that it definitely failed.
        if(raw !== null && e instanceof ApiError && e.status>=400 && e.status<500 && ![401,403,408,429].includes(e.status) && e.code!=='REQUEST_CONFLICT') {
          throw new ApiError('لم نتأكد من نتيجة العملية السابقة رغم رفض محاولة التأكيد. قد تصل أو تكون اتحفظت؛ راجع المسؤول ولا تسجلها مرة أخرى أو تمسح بيانات المتصفح.',0,'RETRY_RESULT_UNCERTAIN');
        }
        // Authentication or a lost response might follow an earlier successful commit.
        if(e instanceof ApiError && e.status>=400 && e.status<500 && e.status!==401 && e.status!==403 && e.status!==408 && e.status!==429 && !(e.status===409 && (!e.code || e.code==='REQUEST_CONFLICT'))) {
          localStorage.removeItem(pendingKey);setPendingRaw(null);
        }
        throw e;
      }
    };
    try {await navigator.locks.request(pendingKey,{ifAvailable:true},async lock=>{if(!lock)throw new Error('في عملية تانية بتتحفظ على الجهاز. انتظر وحدّث الأرقام.');await run();});}
    finally {sending.current=false;}
  }
  async function retryPending(){if(!pending)return;setBusy(true);setError('');try {
    await sendOperation(pending);setReview(null);setDetail(null);setDetailMode(null);saleRequest.current='';receiptRequest.current='';openingRequest.current='';
    setShowSale(false);setRepChoice('');setLines([emptyLine()]);setPaid('');setOrderId('');setReceiptCustomer('');setReceiptAmount('');setReceiptMethod('');setReceiptAdvance(false);setOpeningCustomer('');setOpeningAmount('');
    await refreshAfter('اتأكدنا من العملية واتحدّثت الأرقام.');
  }catch(e){if(pending.kind==='sale' && handleStockFailure(e)){}else if(e instanceof ApiError && e.code==='STALE' && pending.kind==='correction'){setDetail(null);setDetailMode(null);setNeedsRefresh(true);showError('الحساب أو التصحيحات اتغيرت. التصحيح لم يُحفظ، ومسودة المراجعة أُغلقت؛ حدّث الأرقام وافتح العملية من جديد وراجعها.');}else{if(e instanceof ApiError && ['ORDER_CHANGED','ORDER_SOLD','ORDER'].includes(e.code??'')){setReview(null);setShowSale(false);setOrderId('');setNeedsRefresh(true);}showError(err(e));}}finally{setBusy(false);}}
  function saveSale(event:FormEvent) {event.preventDefault();setError('');setMessage('');
    if(!validLines || !Number.isFinite(paidValue) || paidValue<0 || paidValue>total || !hasInputPrecision(paid,2)){showError('راجع الكميات والأسعار والمبلغ المدفوع: الكمية حتى ٣ أرقام عشرية، والمبالغ حتى رقمين.');return;}
    if((mode==='direct' || !!selectedOrder?.recommendation) && (lines.some(l=>!l.productId) || duplicateProducts)){showError('الصنف نفسه مكرر. اكتبه مرة واحدة واجمع كميته في سطر واحد.');return;}
    if((mode==='direct' || !!selectedOrder?.recommendation) && lines.some(l=>!report?.stock.some(s=>s.warehouseId===warehouseId && s.productId===l.productId))){showError('في صنف غير مسجّل في المخزن المختار حسب آخر تحديث. راجع اختيار المخزن أو حدّث بيانات المبيعات.');return;}
    if(mode==='order' && !selectedOrder){showError('اختار طلبية مرسلة.');return;}
    setReview('sale');operationPanel.reveal();
  }
  function entry(event:FormEvent,kind:'receipt'|'opening'){event.preventDefault();setError('');setMessage('');const value=parse(kind==='receipt'?receiptAmount:openingAmount);
    if(!Number.isFinite(value)||value<0||value>1_000_000_000||(kind==='receipt'&&value===0)||!hasInputPrecision(kind==='receipt'?receiptAmount:openingAmount,2)){showError('اكتب مبلغ صحيح بالجنيه والقرش.');return;}
    if(kind==='receipt' && !receiptAdvance && value>(report?.debtors.find(c=>c.id===receiptCustomer)?.due??0)){showError('الدفعة أكبر من المبلغ المسجّل على العميل. لو ده عربون قبل البيع، علّم «دفعة مقدمة».');return;}
    setReview(kind);operationPanel.reveal();
  }
  async function confirmReview(override?:'receipt'){const current=override??review;if(current!=='sale'&&current!=='receipt'&&current!=='opening')return;const step:'sale'|'receipt'|'opening'=current;setError('');setMessage('');setBusy(true);
    try {
      if(step==='sale'){
        const body={id:saleRequest.current||(saleRequest.current=crypto.randomUUID()),customerId,warehouseId,paid:paidValue,...(mode==='order'?{orderId,lines:lines.map(l=>({productId:l.productId,qty:parse(l.qty),price:parsePrice(l.price),...(selectedOrder?.recommendation?{productSnapshot:(({name,unit,unitSize})=>({name,unit,unitSize}))(options!.products.find(p=>p.id===l.productId)!)}:{})}))}:{repId:repChoice==='none'?null:repChoice,lines:lines.map(l=>({productId:l.productId,qty:parse(l.qty),price:parsePrice(l.price),productSnapshot:(({name,unit,unitSize})=>({name,unit,unitSize}))(options!.products.find(p=>p.id===l.productId)!)}))})};
        await sendOperation({path:'/api/sales',body,kind:'sale'});saleRequest.current='';setPaid('');setOrderId('');setLines([emptyLine()]);setShowSale(false);setRepChoice('');setReview(null);await refreshAfter('الفاتورة اتسجلت واتخصمت الكمية من المخزن.');
      } else {
        const ref=step==='receipt'?receiptRequest:openingRequest;
        // `confirmExcess` reuses the same request id: the operator is confirming the same receipt,
        // not creating a second one, and the server treats an identical body under the same id as a
        // duplicate rather than a new payment.
        await sendOperation({path:`/api/sales/${step==='receipt'?'receipts':'opening'}`,body:{id:ref.current||(ref.current=crypto.randomUUID()),customerId:step==='receipt'?receiptCustomer:openingCustomer,amount:parse(step==='receipt'?receiptAmount:openingAmount),...(step==='receipt'?{...(receiptMethod?{method:receiptMethod}:{}),...(receiptAdvance?{advance:true}:{}),...(receiptOverCeiling!==null?{confirmExcess:true}:{})}:{})},kind:step});
        ref.current='';setReceiptOverCeiling(null);
        if(step==='receipt'){setReceiptAmount('');setReceiptCustomer('');}else{setOpeningAmount('');setOpeningCustomer('');}
        const success=step==='receipt'?'الدفعة اتحفظت.':'المديونية القديمة اتحفظت.';setReview(null);await refreshAfter(success);
      }
    }catch(e){
      if(step==='sale' && handleStockFailure(e)){}
      else if(step==='receipt' && e instanceof ApiError && e.code==='OVER_CEILING' && typeof (e.details as {ceiling?:number})?.ceiling==='number'){
        // A question, not an answer: keep the form as it is and show the figures the server used.
        setReceiptOverCeiling((e.details as {ceiling:number}).ceiling);setReview(null);
      }
      else{if(e instanceof ApiError && ['ORDER_CHANGED','ORDER_SOLD','ORDER'].includes(e.code??'')){setReview(null);setShowSale(false);setOrderId('');setNeedsRefresh(true);}showError(err(e));}}finally{setBusy(false);}
  }
  async function showStatement(salesOffset=0,receiptsOffset=0){if(!statementCustomer)return;const customer=statementCustomer,request=++statementRequest.current;setStatementBusy(true);setError('');try{const result=await api<Statement>(`/api/sales/statement/${encodeURIComponent(customer)}?salesOffset=${salesOffset}&receiptsOffset=${receiptsOffset}`);if(request===statementRequest.current&&currentStatementCustomer.current===customer)setStatement(result);}catch(e){if(request===statementRequest.current&&currentStatementCustomer.current===customer){setStatement(null);showError(err(e));}}finally{if(request===statementRequest.current&&currentStatementCustomer.current===customer)setStatementBusy(false);}}
  /**
   * Correcting the opening balance.
   *
   * The server route needs the balance and revision it last showed, so this reads the form first and
   * posts those back: a second manager editing the same debt at the same time gets «اتغيرت» instead of
   * one edit silently overwriting the other.
   */
  /**
   * A receipt over the ceiling, waiting for a deliberate second send.
   *
   * The money may already be in the hand of whoever took it, so refusing outright leaves cash
   * unrecorded. The server answers with the ceiling; this shows it and asks again.
   */
  const [receiptOverCeiling,setReceiptOverCeiling]=useState<number|null>(null);
  const [openingEdit,setOpeningEdit]=useState<{balancePiasters:number;revision:number}|null>(null);
  const [openingDelta,setOpeningDelta]=useState(''),[openingReason,setOpeningReason]=useState('');
  async function startOpeningEdit(customerId:string) {
    setError('');setMessage('');
    try { const form=await api<{balancePiasters:number;revision:number}>(`/api/sales/corrections/opening/${encodeURIComponent(customerId)}`); setOpeningEdit(form); }
    catch(e){setError(e instanceof Error?e.message:'تعذر فتح الرصيد الافتتاحي.');}
  }
  async function submitOpeningEdit(event:FormEvent) {
    event.preventDefault();
    if(!openingEdit||!statement) return;
    const delta=Number(normalizeDecimal(openingDelta));
    if(!Number.isFinite(delta)||delta===0) return;
    setBusy(true);setError('');setMessage('');
    try {
      // `Statement.customer` carries a name and a phone, not an id: the id that was asked for is the
      // one in `statementCustomer`, and using the name here would have addressed a customer that does
      // not exist.
      await api(`/api/sales/corrections/opening/${encodeURIComponent(statementCustomer)}`,{
        method:'POST',
        body:JSON.stringify({id:crypto.randomUUID(),reason:openingReason.trim(),balancePiasters:openingEdit.balancePiasters,revision:openingEdit.revision,amountPiasters:Math.round(delta*100)}),
      });
      setMessage('اتسجل تصحيح الرصيد الافتتاحي.');
      setOpeningEdit(null);setOpeningDelta('');setOpeningReason('');
      await showStatement();
    } catch(e){setError(e instanceof Error?e.message:'تعذر تسجيل التصحيح.');}
    finally{setBusy(false);}
  }
  async function openDetail(type:'sale'|'receipt',id:string,mode:'invoice'|'correction'|'return') {setError('');setMessage('');setBusy(true);try {
    const d=await api<Detail>(`/api/sales/corrections/${type}/${encodeURIComponent(id)}`);setDetail(d);setDetailMode(mode);operationPanel.reveal();
  }catch(e){showError(err(e));}finally{setBusy(false);}}
  async function saveCorrection(values:CorrectionPayload) {if(!detail)return;setError('');setBusy(true);try{
    await sendOperation({path:`/api/sales/corrections/${detail.type}/${encodeURIComponent(detail.record.id)}`,body:{id:crypto.randomUUID(),...values},kind:'correction'});
    const success=detailMode==='return'?'المرتجع اتحفظ. راجع الحساب والمخازن بعد التحديث.':'التصحيح اتحفظ. راجع الحساب بعد التحديث.';
    setDetail(null);setDetailMode(null);await refreshAfter(success);
  }catch(e){if(e instanceof ApiError && e.code==='STALE'){setDetail(null);setDetailMode(null);setNeedsRefresh(true);showError('الحساب أو التصحيحات اتغيرت. التصحيح لم يُحفظ، ومسودة المراجعة أُغلقت؛ حدّث الأرقام وافتح العملية من جديد وراجعها.');}else showError(err(e));}finally{setBusy(false);}}
  async function savePrice(event:FormEvent){event.preventDefault();setError('');setMessage('');const value=parsePrice(priceInput);if(!Number.isFinite(value)||value<0||value>1_000_000_000||!hasInputPrecision(ungroupPrice(priceInput),2)){showError('اكتب سعر صحيح بالجنيه والقرش.');return;}setBusy(true);try{
    await api(`/api/products/${priceProduct}/prices`,{method:'PUT',body:JSON.stringify({prices:[{tierId:priceTier,price:value}]})});await refreshAfter('السعر اتحفظ.');
  }catch(e){showError(err(e));}finally{setBusy(false);}}
  const selectPrice=(product:string,tier:string)=>{setPriceProduct(product);setPriceTier(tier);const value=options?.prices.find(p=>p.productId===product&&p.tierId===tier)?.price;setPriceInput(value===undefined?'':String(value));};
  return <section className="page sales-page">
    <header className="page-head"><div><h2>المبيعات والمخزون</h2><p className="muted">تابع البيعات والباقي على العملاء وأرصدة المخازن.</p></div><div className="filters">
      <button className="btn ghost sm" disabled={pendingRaw!==null||!!review||!!detailMode||needsRefresh||busy||loading||showSale||!!statement||view!=='summary'} onClick={()=>{setOrdersCheckedVersion(ordersVersion);void load();}}>تحديث بيانات المبيعات</button>
      <button className="btn ghost sm" disabled={pendingRaw!==null||!!review||!!detailMode||needsRefresh||busy} onClick={()=>{setView(view==='prices'?'summary':'prices');setError('');setMessage('');}}>{view==='prices'?'رجوع للملخص':'تعديل الأسعار'}</button>
      {view==='summary'&&pendingRaw===null&&!review&&!detailMode&&!needsRefresh&&<button className="btn primary" onClick={()=>{setShowSale(!showSale);setError('');setMessage('');}}>{showSale?'إغلاق':'تسجيل فاتورة'}</button>}
    </div></header>
    {ordersVersion!==ordersCheckedVersion && (showSale||!!review||!!detailMode||statementBusy||!!statement||view!=='summary') && <p className="notice">حالة الطلبيات اتغيرت؛ هتتحدّث القائمة بعد إغلاق الشاشة المفتوحة.</p>}
    {error&&<p className="error reveal-target" ref={errorPanel.ref} tabIndex={-1} role="alert">{error}</p>}{message&&<p className="ok-text" role="status">{message}</p>}
    {pendingRaw!==null?<div className="panel reveal-target" tabIndex={-1} ref={operationPanel.ref}><h3>عملية محتاجة تأكيد</h3>{pending?<><p>الاتصال وقف قبل ما نتأكد من حفظ {pending.kind==='sale'?'الفاتورة':pending.kind==='receipt'?'الدفعة':pending.kind==='correction'?'التصحيح':'المديونية القديمة'}. اضغط تأكيد العملية لإعادة إرسال نفس الطلب بأمان، من غير تكرار.</p><button className="btn primary" disabled={busy} onClick={()=>void retryPending()}>تأكيد العملية</button></>:<p className="error" role="alert">تعذر قراءة العملية المعلقة على الجهاز؛ قد تكون اتحفظت بالفعل. راجع المسؤول وحساب العميل قبل تسجيل أي عملية أخرى، ولا تمسح بيانات المتصفح.</p>}</div>:needsRefresh?<div className="panel"><h3>لازم نحدّث الأرقام الأول</h3><p>الأرقام غير متاحة أو ممكن تكون قديمة. حدّثها قبل أي عملية جديدة.</p><button className="btn primary" disabled={loading} onClick={()=>void load()}>تحديث الأرقام</button></div>:loading&&!options?<p>جارٍ التحميل…</p>:!options||!report?<button className="btn ghost sm" onClick={()=>void load()}>حاول تاني</button> :review?<div className="panel reveal-target" ref={operationPanel.ref} tabIndex={-1} aria-label="مراجعة العملية"><h3>راجع البيانات قبل الحفظ</h3>
      {review==='sale'?<>
        <p><strong>العميل:</strong> {options.customers.find(c=>c.id===customerId)?.name} {options.customers.find(c=>c.id===customerId)?.phone} · رقم {customerId.slice(-6)}</p>
        <p><strong>المخزن:</strong> {options.warehouses.find(w=>w.id===warehouseId)?.name}</p>
        <p><strong>المهندس:</strong> {mode==='order'?selectedOrder?.repName:repChoice==='none'?'بدون مهندس':options.reps.find(r=>r.id===repChoice)?.name}</p>
        {mode==='order'&&selectedOrder&&<p><strong>الطلبية:</strong> {dateTimeText(selectedOrder.sentAt,timezone)} · رقم {selectedOrder.id.slice(-8)}</p>}
        {mode==='order'&&selectedOrder?.recommendation&&<p className="notice">ترشيح المهندس الأصلي: {selectedOrder.recommendation}</p>}
        <ul className="sale-order-lines">{(lines.map(l=>{const p=mode==='order'&&!selectedOrder?.recommendation?selectedOrder?.lines.find(x=>x.productId===l.productId):options.products.find(x=>x.id===l.productId);return {productId:l.productId,name:p?.name??'',unit:p?.unit??'',unitSize:p?.unitSize??'',qty:parse(l.qty),price:parsePrice(l.price)};})).map(l=><li key={l.productId}><strong>{l.name}</strong> · {qtyText(l.qty)} {l.unit} {l.unitSize} × {cash(l.price)} للوحدة{mode==='order'&&selectedOrder&&!selectedOrder.recommendation&&` · ترشيح المهندس: ${recommendationQty(selectedOrder.lines.find(x=>x.productId===l.productId)!.qty)}`}</li>)}</ul>
        {mode==='order'&&selectedOrder&&selectedOrder.lines.some(l=>!lines.some(x=>x.productId===l.productId))&&<p className="notice">أصناف مستبعدة من الفاتورة: {selectedOrder.lines.filter(l=>!lines.some(x=>x.productId===l.productId)).map(l=>l.name).join('، ')}. ترشيح المهندس الأصلي محفوظ.</p>}
        <p><strong>الإجمالي: {cash(total)} · المدفوع الآن: {cash(paidValue)} · الباقي من الفاتورة: {cash(Math.round((total-paidValue)*100)/100)}</strong></p>
        {!options.customers.find(c=>c.id===customerId)?.hasOpening&&<p className="muted small">الرصيد قبل النظام لم يُحدَّد؛ ده مش معناه إن العميل عليه فلوس قديمة. لو جديد بلا حساب سابق، سجّل رصيده السابق صفر بعد المراجعة.</p>}{mode==='direct'&&options.orders.some(o=>o.customerId===customerId)&&<p className="notice">تأكد إن الفاتورة دي مش نفس طلبية مرسلة للعميل.</p>}<p className="notice">بعد التأكيد هيتخصم المخزون، والفاتورة لا يمكن تعديلها مباشرة؛ التصحيح مسجل ومراجع. راجع العميل والأصناف والمبلغ كويس.</p>
      </>:<>
        <p><strong>العميل:</strong> {(review==='receipt'?report.debtors.find(c=>c.id===receiptCustomer):options.customers.find(c=>c.id===openingCustomer))?.name} · رقم {(review==='receipt'?receiptCustomer:openingCustomer).slice(-6)}</p>
        {review==='receipt'?<>{!options.customers.find(c=>c.id===receiptCustomer)?.hasOpening&&<p className="muted small">الرصيد قبل النظام لم يُحدَّد؛ ده مش معناه إن العميل عليه فلوس قديمة. لو جديد بلا حساب سابق، سجّل رصيده السابق صفر بعد المراجعة.</p>}<p><strong>الباقي المسجّل قبل الدفعة:</strong> {cash(report.debtors.find(c=>c.id===receiptCustomer)?.due??0)}</p><p><strong>الدفعة:</strong> {cash(parse(receiptAmount))} · <strong>الباقي بعدها:</strong> {cash(Math.round(((report.debtors.find(c=>c.id===receiptCustomer)?.due??0)-parse(receiptAmount))*100)/100)}</p></>:<><p><strong>المديونية القديمة:</strong> {cash(parse(openingAmount))}</p><p className="notice">تتسجل مرة واحدة ولا يمكن تعديلها من الشاشة. تأكد إنها لا تشمل البيعات المسجلة هنا.</p></>}
      </>}
      <div className="filters"><button className="btn primary" disabled={busy} onClick={()=>void confirmReview()}>تأكيد وحفظ</button><button className="btn ghost" disabled={busy} onClick={()=>{setReview(null);setError('');}}>رجوع للتعديل</button></div>
    </div>:detail&&detailMode==='invoice'?<div className="reveal-target" tabIndex={-1} ref={operationPanel.ref}><SaleInvoice key={detail.version} detail={detail} timezone={timezone} onRefresh={setDetail} onBack={()=>{setDetail(null);setDetailMode(null);}}/></div>:detail&&(detailMode==='correction'||detailMode==='return')?<div className="reveal-target" tabIndex={-1} ref={operationPanel.ref}><SaleCorrection key={`${detailMode}:${detail.type}:${detail.record.id}:${detail.revision}`} detail={detail} timezone={timezone} busy={busy} returnMode={detailMode==='return'} onBack={()=>{setDetail(null);setDetailMode(null);}} onSave={saveCorrection}/></div>:view==='advanced'?<><button className="btn ghost sm" onClick={()=>{setView('prices');void load();}}>رجوع للتسعير</button><Products timezone={timezone} /></>:view==='prices'?<>
      <form className="panel" onSubmit={savePrice}><h3>تعديل سعر صنف</h3><div className="work-form">
        {choiceField('priceProduct','تصفية الأصناف للتسعير')}<label className="field"><span>الصنف</span><select required value={priceProduct} onFocus={()=>void loadOptionPage('priceProduct',choice('priceProduct'))} onChange={e=>selectPrice(e.target.value,priceTier)}><option value="">اختار الصنف</option>{options.products.filter(p=>p.id===priceProduct||matchesSearch(choice('priceProduct'),p.name,p.unit,p.unitSize,p.id)).map(p=><option key={p.id} value={p.id}>{p.name} · {p.unit} {p.unitSize}</option>)}</select></label>
        <label className="field"><span>نوع السعر</span><select required value={priceTier} onChange={e=>selectPrice(priceProduct,e.target.value)}><option value="">اختار نوع السعر</option>{options.tiers.filter(t=>t.active).map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
        <label className="field"><span>سعر العبوة (ج.م)</span><input required inputMode="decimal" value={priceInput} onChange={e=>setPriceInput(e.target.value)} placeholder="اكتب السعر" /></label>
        <button className="btn primary" disabled={busy}>حفظ السعر</button>
      </div><p className="muted small">السعر للعبوة المكتوبة، وبيتقترح حسب نوع سعر العميل. الكسور بالنقطة أو ٫؛ فواصل الآلاف في مجموعات من ٣ أرقام فقط.</p></form>
      <button className="btn ghost sm" onClick={()=>setView('advanced')}>إدارة الأصناف وأنواع الأسعار</button>
    </>:<>
      {!showSale&&!statement&&<SalesPeriodExport timezone={timezone} />}
      {showSale&&<form className="panel" onSubmit={saveSale}><h3>تسجيل فاتورة</h3><p className="muted small">تأكيد الفاتورة بيسجّل البيع وبيخصم الكمية من المخزن. فريق المبيعات يحدد الأسعار هنا. الأرصدة المعروضة من آخر تحديث وقد تتغير؛ السيرفر يتحقق منها عند الحفظ.</p><div className="work-form">
        <label className="field"><span>نوع الفاتورة</span><select value={mode} onChange={e=>{setMode(e.target.value as typeof mode);setOrderId('');setCustomerId('');setRepChoice('');setLines([emptyLine()]);saleRequest.current='';}}><option value="direct">فاتورة مباشرة</option><option value="order">من طلبية مرسلة</option></select></label>
        {mode==='order'&&choiceField('order','تصفية الطلبات المرسلة')}
        {mode==='order'&&<label className="field"><span>الطلبية</span><select required value={orderId} onFocus={()=>void loadOptionPage('order',choice('order'))} onChange={e=>{const o=options.orders.find(x=>x.id===e.target.value);setOrderId(e.target.value);setCustomerId(o?.customerId||'');if(o?.customerId)void loadOptionPage('saleCustomer',o.customerId);setLines(o&&!o.recommendation?o.lines.map(l=>({key:l.productId,productId:l.productId,qty:String(l.qty),price:suggested(l.productId,o.customerId,o.priceTierId),priceEdited:false})):[emptyLine()]);saleRequest.current='';}}><option value="">اختار طلبية</option>{options.orders.filter(o=>o.id===orderId||matchesSearch(choice('order'),o.customerName,o.repName,o.id,o.recommendation)).map(o=><option key={o.id} value={o.id}>{o.customerName} · {o.repName} · {dateTimeText(o.sentAt,timezone)} · مرسلة · {o.id.slice(-8)}</option>)}</select></label>}
        {mode==='direct'&&choiceField('saleCustomer','تصفية أسماء المشترين للفاتورة')}
        <label className="field"><span>العميل</span><select required value={customerId} disabled={mode==='order'} onFocus={()=>mode==='direct'&&void loadOptionPage('saleCustomer',choice('saleCustomer'))} onChange={e=>{setCustomerId(e.target.value);setLines(ls=>ls.map(l=>l.priceEdited?l:{...l,price:suggested(l.productId,e.target.value)}));void loadOptionPage('order',e.target.value);saleRequest.current='';}}><option value="">اختار العميل</option>{options.customers.filter(c=>c.id===customerId||matchesSearch(choice('saleCustomer'),c.name,c.phone,c.id)).map(c=><option key={c.id} value={c.id}>{c.name}{c.phone?` · ${c.phone}`:''} · رقم {c.id.slice(-6)}</option>)}</select></label>
        {mode==='direct'&&choiceField('rep','تصفية أسماء الفريق')}
        {mode==='direct'?<label className="field"><span>المهندس المسؤول</span><select required value={repChoice} onFocus={()=>void loadOptionPage('rep',choice('rep'))} onChange={e=>{setRepChoice(e.target.value);saleRequest.current='';}}><option value="">اختار المهندس أو بدون مهندس</option><option value="none">بدون مهندس</option>{options.reps.filter(r=>r.id===repChoice||matchesSearch(choice('rep'),r.name,r.region,r.id)).map(r=><option key={r.id} value={r.id}>{r.name} · {r.region} · {r.id.slice(-6)}</option>)}</select></label>:selectedOrder&&<p><strong>مهندس الطلبية:</strong> {selectedOrder.repName}</p>}
        {choiceField('warehouse','تصفية أماكن التخزين')}
        <label className="field"><span>المخزن</span><select required value={warehouseId} onFocus={()=>void loadOptionPage('warehouse',choice('warehouse'))} onChange={e=>{setWarehouseId(e.target.value);saleRequest.current='';}}><option value="">اختار المخزن</option>{options.warehouses.filter(w=>w.id===warehouseId||matchesSearch(choice('warehouse'),w.name,w.id)).map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
      </div>
      {mode==='direct'&&customerId&&options.orders.some(o=>o.customerId===customerId)&&<p className="notice">للعميل طلبية منتظرة. لو الفاتورة دي لها، اختار «من طلبية مرسلة» بدل المباشرة.</p>}
      {mode==='order'&&selectedOrder?.recommendation&&<><p className="notice">ترشيح المهندس الأصلي: {selectedOrder.recommendation}</p>{selectedOrder.notes&&<p className="notice">ملاحظة المهندس: {selectedOrder.notes}</p>}<p className="muted small">اختار أصناف الفاتورة وكمياتها وأسعارها بعد مراجعة ترشيح المهندس المكتوب.</p></>}
      {mode==='direct'||!!selectedOrder?.recommendation?<div className="stack">{lines.map((l,i)=><div className="sale-line" key={l.key}>
        {choiceField(`product:${l.key}`,`تصفية الأصناف للسطر ${formatNumber(i+1)}`)}
        <label className="field"><span>الصنف {formatNumber(i+1)}</span><select required value={l.productId} onFocus={()=>void loadOptionPage(`product:${l.key}`,choice(`product:${l.key}`))} onChange={e=>changeLine(l.key,{productId:e.target.value,price:suggested(e.target.value,customerId),priceEdited:false})}><option value="">اختار الصنف</option>{options.products.filter(p=>p.id===l.productId||((!warehouseId || report.stock.some(s=>s.warehouseId===warehouseId && s.productId===p.id)) && matchesSearch(choice(`product:${l.key}`),p.name,p.unit,p.unitSize,p.id))).map(p=>{const balance=report.stock.find(s=>s.warehouseId===warehouseId&&s.productId===p.id);return <option key={p.id} value={p.id}>{p.name} · {p.unit} {p.unitSize}{warehouseId ? balance ? ` · رصيد آخر تحديث ${qtyText(balance.qty!)}` : ' · غير مسجّل في المخزن' : ''}</option>;})}</select></label>
        <label className="field"><span>الكمية</span><input required inputMode="decimal" value={l.qty} onChange={e=>changeLine(l.key,{qty:e.target.value})} /></label>
        <label className="field"><span>سعر الوحدة (ج.م)</span><input required inputMode="decimal" value={l.price} onChange={e=>changeLine(l.key,{price:e.target.value,priceEdited:true})} /></label>
        {lines.length>1&&<button type="button" className="btn ghost sm" onClick={()=>{setLines(v=>v.filter(x=>x.key!==l.key));saleRequest.current='';}}>إزالة الصنف</button>}
        {options.products.filter(p=>p.id===l.productId).map(p=><p className="sale-unit" key={p.id}>وحدة الكمية: <strong>{p.unit}</strong>{p.unitSize&&<> · حجم الوحدة: <strong>{p.unitSize}</strong></>}</p>)}
      </div>)}<button type="button" className="btn ghost sm" onClick={()=>{setLines(v=>[...v,emptyLine()]);saleRequest.current='';}}>إضافة صنف</button></div>:selectedOrder&&<div className="stack">
        {selectedOrder.notes&&<p className="notice">ملاحظة المهندس: {selectedOrder.notes}</p>}
          <p className="muted small">كمية المهندس للترشيح فقط ومحفوظة كما أرسلها. اكتب الكمية المباعة بحد أقصى ٣ أرقام بعد العلامة العشرية، وحدد السعر، أو استبعد صنفًا لم يُبع.</p>
          {selectedOrder.lines.map(l=>{const edit=lines.find(x=>x.productId===l.productId);const lineName=selectedOrder.lines.filter(x=>x.name===l.name).length>1?`${l.name} · ${l.unit} ${l.unitSize}`:l.name;return <div className="sale-line" key={l.productId}>
            <label><input type="checkbox" checked={!!edit} onChange={e=>{saleRequest.current='';setLines(prev=>e.target.checked?[...prev,{key:l.productId,productId:l.productId,qty:String(l.qty),price:suggested(l.productId,selectedOrder.customerId),priceEdited:false}]:prev.filter(x=>x.productId!==l.productId));}} /> بيع {lineName}</label>
            <span>ترشيح المهندس: {recommendationQty(l.qty)} {l.unit} {l.unitSize}{l.notes?` · ${l.notes}`:''}</span>
            <p className="sale-unit">وحدة الكمية: <strong>{l.unit}</strong>{l.unitSize&&<> · حجم الوحدة: <strong>{l.unitSize}</strong></>}</p>
            {edit&&<><label className="field"><span>الكمية المباعة · {lineName}</span><input required inputMode="decimal" value={edit.qty} onChange={e=>changeLine(edit.key,{qty:e.target.value})} /></label>
            <label className="field"><span>سعر الوحدة · {lineName} (ج.م)</span><input required inputMode="decimal" value={edit.price} onChange={e=>changeLine(edit.key,{price:e.target.value,priceEdited:true})} /></label></>}
          </div>;})}
      </div>}
      {duplicateProducts&&<p className="error" role="alert">الصنف نفسه مكرر. اكتبه مرة واحدة واجمع كميته في سطر واحد؛ مش هتقدر تراجع الفاتورة قبل تصحيح التكرار.</p>}
      {mode==='order'&&selectedOrder&&!validLines&&<p className="error">اختار صنفًا على الأقل واكتب كمية صحيحة وسعرًا بالجنيه والقرش لكل صنف مباع.</p>}
      <p className="muted small">قيمة كل صنف بتتقرب لأقرب قرش قبل جمع الإجمالي. في السعر، الكسور بالنقطة أو ٫، وفواصل الآلاف في مجموعات من ٣ أرقام فقط.</p>
      <div className="work-form"><label className="field"><span>المدفوع دلوقتي (ج.م)</span><input required inputMode="decimal" value={paid} onChange={e=>{setPaid(e.target.value);saleRequest.current='';}} placeholder="اكتب 0 لو كله آجل" /></label></div>
      <p><strong>الإجمالي: {validLines?cash(total):'اكتب الكميات والأسعار'}</strong>{validLines&&Number.isFinite(paidValue)&&paidValue<=total?` · الباقي: ${cash(Math.round((total-paidValue)*100)/100)}`:''}</p>
      <p className="muted small">بعد التأكيد، لا يمكن تعديل الفاتورة مباشرة؛ أي تصحيح يتسجل بسبب واضح.</p><button className="btn primary" disabled={busy}>مراجعة الفاتورة</button>
      </form>}
      <div className="stats"><div className="stat"><span className="label">صافي الفواتير المسجّلة</span><strong>{cash(report.sales)}</strong><small>{formatNumber(report.count)} فاتورة</small></div><div className="stat"><span className="label">المدفوع المسجّل</span><strong>{cash(report.collected)}</strong><small>بعد تصحيح المبالغ وردها</small></div><div className="stat"><span className="label">الباقي المسجّل على العملاء</span><strong>{cash(report.due)}</strong><small>يشمل المديونية القديمة المسجلة</small></div></div>
      <p className="muted small">الأرقام تشمل ما سُجّل هنا فقط. لو العميل عليه رصيد قديم، سجّله بعد مراجعته عشان حسابه يكون كاملًا.</p>
      <div className="panel"><h3>الباقي على العملاء</h3>{report.debtors.length===0?<p className="muted">مفيش مبالغ متبقية من العمليات المسجلة.</p>:<SearchableList label="الباقي على العملاء" items={report.debtors} text={c=>[c.name,c.phone,c.id,c.due]}>{rows=><div className="kpi-table-wrap"><table className="kpi-table sales-table"><thead><tr><th>العميل</th><th>الباقي</th><th></th></tr></thead><tbody>{rows.map(c=><tr key={c.id}><td>{c.name}{c.phone&&<small> · {c.phone}</small>} <small>· رقم {c.id.slice(-6)}</small></td><td>{cash(c.due)}</td><td><button className="btn ghost sm" onClick={()=>{setReceiptCustomer(c.id);receiptRequest.current='';void loadOptionPage('receipt',choice('receipt'));document.getElementById('sales-receipt')?.scrollIntoView({behavior:'smooth',block:'center'});}}>تسجيل دفعة</button></td></tr>)}</tbody></table></div>}</SearchableList>}
      <form id="sales-receipt" onSubmit={e=>void entry(e,'receipt')}><h4>تسجيل دفعة</h4><div className="work-form">{choiceField('receipt','تصفية أسماء المشترين للدفعة')}<label className="field"><span>العميل (الدفعة)</span><select required value={receiptCustomer} onFocus={()=>void loadOptionPage('customers',choice('receipt'))} onChange={e=>{setReceiptCustomer(e.target.value);receiptRequest.current='';}}><option value="">اختار العميل</option>{(() => {
            const listed = options.customers.filter(c=>c.id===receiptCustomer||matchesSearch(choice('receipt'),c.name,c.phone,c.id));
            // The «تسجيل دفعة» button on a debtor row sets the customer without opening this select, so
            // the directory may not have loaded yet. The row we came from carries the name and the
            // due, and the option must exist or the form silently posts the previous (empty) choice.
            if (receiptCustomer && !listed.some(c=>c.id===receiptCustomer)) {
              const row = report.debtors.find(d=>d.id===receiptCustomer);
              if (row) listed.unshift({ id: row.id, name: row.name, phone: row.phone, priceTierId: null, hasOpening: 0 });
            }
            return listed.map(c=>{const due=report.debtors.find(d=>d.id===c.id)?.due;return <option key={c.id} value={c.id}>{c.name}{c.phone?` · ${c.phone}`:''} · رقم {c.id.slice(-6)}{due!==undefined?` · ${cash(due)}`:''}</option>;});
          })()}</select></label><label className="field"><span>المبلغ (ج.م)</span><input required inputMode="decimal" value={receiptAmount} onChange={e=>{setReceiptAmount(e.target.value);receiptRequest.current='';}} /></label>
        <label className="field"><span>طريقة الدفع</span><select value={receiptMethod} onChange={e=>{setReceiptMethod(e.target.value as typeof receiptMethod);receiptRequest.current='';}}><option value="">غير محدد</option><option value="cash">كاش</option><option value="transfer">تحويل بنكي</option><option value="cheque">شيك</option></select></label>
        <label className="field inline"><input type="checkbox" checked={receiptAdvance} onChange={e=>{setReceiptAdvance(e.target.checked);receiptRequest.current='';}} /><span>دفعة مقدمة (عربون قبل البيع)</span></label><button className="btn primary sm" disabled={busy}>مراجعة الدفعة</button></div></form>
      <details><summary>تسجيل مديونية قديمة</summary><p className="muted small">اكتب الرصيد القديم مرة واحدة لكل عميل بعد مراجعته، من غير البيعات المسجلة هنا. ما ينفعش تعدّله بعد الحفظ.</p><form onSubmit={e=>void entry(e,'opening')}><div className="work-form">{choiceField('opening','تصفية أسماء المشترين للرصيد السابق')}<label className="field"><span>العميل للمديونية القديمة</span><select required value={openingCustomer} onFocus={()=>void loadOptionPage('opening',choice('opening'))} onChange={e=>{setOpeningCustomer(e.target.value);openingRequest.current='';}}><option value="">اختار العميل</option>{options.customers.filter(c=>!c.hasOpening&&(c.id===openingCustomer||matchesSearch(choice('opening'),c.name,c.phone,c.id))).map(c=><option key={c.id} value={c.id}>{c.name}{c.phone?` · ${c.phone}`:''} · رقم {c.id.slice(-6)}</option>)}</select></label><label className="field"><span>الرصيد القديم (ج.م)</span><input required inputMode="decimal" value={openingAmount} onChange={e=>{setOpeningAmount(e.target.value);openingRequest.current='';}} /></label><button className="btn primary sm" disabled={busy}>مراجعة المديونية</button></div></form></details></div>
      {/* Money the office is holding for a customer. It is not a debt anyone can forget: the
          customer will ask for it, and nothing on this screen said where it goes. The route is a
          correction on the invoice he paid — «استُلم ثم رُد للعميل فعلًا» — which is the only place
          the cash leaves the books and the balance moves back to zero. */}
      {report.credit>0&&<div className="panel"><h3>أرصدة لصالح العملاء: {cash(report.credit)}</h3>
        <p>مبالغ دفعها العميل زيادة عن قيمة بضاعته بعد المرتجعات. <strong>الفلوس في الخزنة، مش دَين عليه.</strong></p>
        <p className="muted">عشان تردّها: افتح فاتورة العميل ← «تصحيح» ← «استُلم ثم رُد للعميل فعلًا» واكتب المبلغ. الرصيد يرجع صفر وحركة الخزنة تتسجل باسم اللي ردّ.</p>
        <SearchableList label="الأرصدة لصالح العملاء" items={report.creditors} text={c=>[c.name,c.id,c.credit]}>{rows=><ul>{rows.map(c=><li key={c.id}>{c.name} · رقم {c.id.slice(-6)} · <strong>{cash(c.credit)}</strong></li>)}</ul>}</SearchableList></div>}
      <div className="panel"><h3>مراجعة حساب عميل</h3><p className="muted small">شوف المديونية القديمة والبيعات والدفعات المسجلة هنا بالتفصيل.</p><div className="work-form">
        <label className="field"><span>بحث عن عميل لمراجعة الحساب</span><input type="search" value={statementSearch} onChange={e=>{const value=e.target.value;setStatementSearch(value);statementRequest.current++;setStatementBusy(false);setStatementCustomer('');setStatement(null);scheduleOptionSearch('statementCustomer',value);}} placeholder="الاسم أو الهاتف أو رقم العميل" /></label>
        <label className="field"><span>العميل لمراجعة الحساب</span><select value={statementCustomer} onFocus={()=>void loadOptionPage('statementCustomer',statementSearch)} onChange={e=>{statementRequest.current++;setStatementBusy(false);setStatementCustomer(e.target.value);setStatement(null);}}><option value="">اختار العميل</option>{options.statementCustomers.filter(c=>c.id===statementCustomer||matchesSearch(statementSearch,c.name,c.phone,c.id)).map(c=><option key={c.id} value={c.id}>{c.name}{c.phone?` · ${c.phone}`:''} · رقم {c.id.slice(-6)}{c.active?'':' · موقوف'}</option>)}</select></label>
        {optionQueries.current.statementCustomers===statementSearch&&optionPages.statementCustomers?.hasMore&&<button type="button" className="btn ghost sm" onClick={()=>void loadOptionPage('statementCustomer',statementSearch,true)}>تحميل عملاء إضافيين ({optionPages.statementCustomers.total-optionPages.statementCustomers.offset})</button>}
        <button className="btn ghost sm" disabled={!statementCustomer||statementBusy} onClick={()=>void showStatement()}>عرض الحساب</button></div>
        {statement&&<div aria-label="حساب العميل"><h4>{statement.customer.name} {statement.customer.phone}</h4><p><strong>{statement.credit>0?`رصيد لصالح العميل: ${cash(statement.credit)}`:`الباقي المسجّل: ${cash(statement.due)}`}</strong></p>
        <p>{statement.opening?`المديونية القديمة: ${cash(statement.opening.amount)} · ${statement.opening.actorName} · ${dateTimeText(statement.opening.createdAt,timezone)}`:'لا يوجد رصيد افتتاحي مسجّل.'}
          {statement.opening&&<button className="btn ghost sm" disabled={busy} onClick={()=>void startOpeningEdit(statementCustomer)}>تصحيح الرصيد الافتتاحي</button>}
        </p>
        {openingEdit&&<form className="filters" onSubmit={submitOpeningEdit}>
          <p className="muted small">التصحيح بيسجّل فرقًا (سالب للتخفيض)، ويحفظ السبب. الرصيد الحالي {cash(openingEdit.balancePiasters/100)}.</p>
          <input required inputMode="decimal" value={openingDelta} onChange={e=>setOpeningDelta(e.target.value)} placeholder="الفرق بالجنيه، مثال: -200" />
          <input required minLength={5} maxLength={500} value={openingReason} onChange={e=>setOpeningReason(e.target.value)} placeholder="سبب التصحيح" />
          <button className="btn primary sm" disabled={busy||!openingReason.trim()||!openingDelta.trim()}>تسجيل التصحيح</button>
          <button type="button" className="btn ghost sm" disabled={busy} onClick={()=>{setOpeningEdit(null);setOpeningDelta('');setOpeningReason('');}}>إلغاء</button>
        </form>}
        <h4>البيعات</h4>{!statement.sales.length?<p className="muted">لا توجد بيعات مسجلة.</p>:<SearchableList label="فواتير العميل" items={statement.sales} scope="البحث في صفحة البيعات الحالية فقط؛ استخدم بيعات أقدم أو أحدث لباقي الصفحات." text={s=>[s.invoiceNumber,s.id,s.warehouseName,s.actorName,s.repName,...s.lines.map(l=>l.name)]}>{rows=>rows.map(s=><details key={s.id}><summary>{dateTimeText(s.createdAt,timezone)} · {cash(s.total)} · فاتورة رقم {formatNumber(s.invoiceNumber)} · القيمة الأصلية{s.corrected?' · عليها تصحيحات':''}</summary><div className="filters"><button className="btn ghost sm" disabled={busy} onClick={()=>void openDetail('sale',s.id,'invoice')}>عرض الفاتورة</button><button className="btn primary sm" disabled={busy} onClick={()=>void openDetail('sale',s.id,'return')}>تسجيل مرتجع</button><button className="btn ghost sm" disabled={busy} onClick={()=>void openDetail('sale',s.id,'correction')}>تصحيح أو تسجيل مرتجع</button></div><p>المخزن: {s.warehouseName} · المهندس: {s.repName||'غير محدد'}{s.repDeleted?' (حساب محذوف)':s.repSource==='legacy'?' (من الطلبية القديمة)':''} · المسجّل: {s.actorName} · المدفوع وقت البيع: {cash(s.paid)}</p><ul className="sale-order-lines">{s.lines.map((l,i)=><li key={i}>{l.name} · {qtyText(l.qty)} {l.unit} {l.unitSize} × {cash(l.price)} = {cash(l.amount)}</li>)}</ul></details>)}</SearchableList>}
        {(statement.moreSales||statement.salesOffset>0)&&<div className="filters"><button className="btn ghost sm" disabled={statementBusy||statement.salesOffset===0} onClick={()=>void showStatement(Math.max(0,statement.salesOffset-100),statement.receiptsOffset)}>بيعات أحدث</button><button className="btn ghost sm" disabled={statementBusy||!statement.moreSales} onClick={()=>void showStatement(statement.salesOffset+100,statement.receiptsOffset)}>بيعات أقدم</button></div>}<h4>الدفعات اللاحقة</h4>{!statement.receipts.length?<p className="muted">لا توجد دفعات لاحقة مسجلة.</p>:<SearchableList label="دفعات العميل" items={statement.receipts} scope="البحث في صفحة الدفعات الحالية فقط." text={r=>[r.id,r.actorName,r.amount]}>{rows=><ul className="stack-list">{rows.map(r=><li key={r.id}>{dateTimeText(r.createdAt,timezone)} · {cash(r.amount)}{r.method?` · ${r.method==='cash'?'كاش':r.method==='transfer'?'تحويل':'شيك'}`:''} · {r.actorName} · رقم {r.id.slice(-8)} {r.corrected?'· عليها تصحيحات':''} <button className="btn ghost sm" disabled={busy} onClick={()=>void openDetail('receipt',r.id,'correction')}>تصحيح الدفعة</button></li>)}</ul>}</SearchableList>}{(statement.moreReceipts||statement.receiptsOffset>0)&&<div className="filters"><button className="btn ghost sm" disabled={statementBusy||statement.receiptsOffset===0} onClick={()=>void showStatement(statement.salesOffset,Math.max(0,statement.receiptsOffset-100))}>دفعات أحدث</button><button className="btn ghost sm" disabled={statementBusy||!statement.moreReceipts} onClick={()=>void showStatement(statement.salesOffset,statement.receiptsOffset+100)}>دفعات أقدم</button></div>}</div>}
      </div>
      {receiptOverCeiling!==null&&<div className="notice warn" role="alert">
        <p><strong>الدفعة {cash(parse(receiptAmount))} أكبر من السقف المسموح ({cash(receiptOverCeiling)}).</strong></p>
        <p> لو الفلوس اتقبضت فعلًا وانت متأكد من الرقم، أكّد وهتتسجل باسمك في سجل التدقيق مع السقف. لو الرقم غلط، عدّله وأعد الإرسال.</p>
        <button className="btn danger sm" disabled={busy} onClick={()=>void confirmReview('receipt')}>أنا متأكد — سجّل الدفعة</button>
        <button className="btn ghost sm" disabled={busy} onClick={()=>setReceiptOverCeiling(null)}>رجوع</button>
      </div>}
      <div className="panel"><h3>المباع حسب الصنف</h3>{report.soldItems.length===0?<p className="muted">مفيش فواتير مسجلة لسه.</p>:<SearchableList label="المباع حسب الصنف" items={report.soldItems} text={p=>[p.name,p.unit,p.unitSize]}>{rows=><div className="kpi-table-wrap"><table className="kpi-table sales-table"><thead><tr><th>الصنف</th><th>الكمية المباعة</th><th>قيمة البيع</th></tr></thead><tbody>{rows.map((p,i)=><tr key={i}><td>{p.name}</td><td>{qtyText(p.qty)} {p.unit} {p.unitSize}</td><td>{cash(p.amount)}</td></tr>)}</tbody></table></div>}</SearchableList>}</div>
      <div className="panel"><h3>الموجود في المخازن</h3>{report.stock.length===0?<p className="muted">ضيف مخزن وصنف عشان تظهر الأرصدة.</p>:<SearchableList label="الموجود في المخازن" items={report.stock} text={s=>[s.warehouseName,s.productName,s.unit,s.unitSize]}>{rows=><div className="kpi-table-wrap"><table className="kpi-table sales-table"><thead><tr><th>المخزن</th><th>الصنف</th><th>الرصيد</th></tr></thead><tbody>{rows.map(s=><tr key={`${s.warehouseId}:${s.productId}`}><td>{s.warehouseName}</td><td>{s.productName} · {s.unit} {s.unitSize}</td><td>{s.qty===null?'الرصيد لم يُسجّل':`${qtyText(s.qty)} ${s.unit} ${s.unitSize}`}</td></tr>)}</tbody></table></div>}</SearchableList>}</div>
      <InvoiceSearch timezone={timezone} busy={busy||showSale} onOpen={(id,mode)=>void openDetail('sale',id,mode)} />
      <div className="panel"><h3>آخر الفواتير</h3>{report.latest.length===0?<p className="muted">مفيش فواتير مسجلة لسه.</p>:<SearchableList label="آخر الفواتير" items={report.latest} scope="البحث في آخر ٥٠ فاتورة فقط؛ للفواتير الأقدم افتح حساب العميل." text={s=>[s.invoiceNumber,s.id,s.customerName,s.warehouseName]}>{rows=><div className="kpi-table-wrap"><table className="kpi-table sales-table"><thead><tr><th>رقم الفاتورة</th><th>العميل</th><th>المخزن</th><th>قيمة البيع وقت التسجيل</th><th>المدفوع وقت البيع</th><th>التاريخ</th></tr></thead><tbody>{rows.map(s=><tr key={s.id}><td>{formatNumber(s.invoiceNumber)}</td><td>{s.customerName}</td><td>{s.warehouseName}</td><td>{cash(s.total)} {s.corrected?'· عليها تصحيحات':''}</td><td>{cash(s.paid)}</td><td>{dateTimeText(s.createdAt,timezone)} <button className="btn ghost sm" disabled={busy} onClick={()=>void openDetail('sale',s.id,'invoice')}>الفاتورة</button></td></tr>)}</tbody></table></div>}</SearchableList>}<p className="muted small">آخر ٥٠ فاتورة؛ الإجماليات فوق لكل الفواتير المسجلة.</p></div>
      {report.payments.length>0&&<div className="panel"><h3>آخر الدفعات</h3><SearchableList label="آخر الدفعات" items={report.payments} scope="البحث في آخر ٥٠ دفعة فقط؛ للدفعات الأقدم افتح حساب العميل." text={p=>[p.customerName,p.amount]}>{rows=><ul className="stack-list">{rows.map((p,i)=><li key={i}>{p.customerName} · {cash(p.amount)} · {dateTimeText(p.createdAt,timezone)} {p.corrected?'· عليها تصحيحات':''}</li>)}</ul>}</SearchableList><p className="muted small">آخر ٥٠ دفعة.</p></div>}
    </>}
  </section>;
}
