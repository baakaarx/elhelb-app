import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from './api';
import { ago, formatNumber } from './session';
import type { ManagerAlert } from './types';

type Priorities = {
  orderCount:number; unassignedCustomers:number; openVisitCount:number; emptyStockCount:number; warehouses:number; uninitialized:number;
  waitingOrders:{id:string;customerName:string;repName:string;sentAt:number}[];
  openVisits:{id:string;customerName:string;repName:string;checkedInAt:number}[];
  emptyStock:{warehouseName:string;productName:string;unit:string;unitSize:string}[];
};

export default function AgentPanel({ alerts, onNavigate }: { alerts:ManagerAlert[]; onNavigate:(tab:'reports'|'live')=>void }) {
  const [priorities,setPriorities]=useState<Priorities|null>(null), [priorityError,setPriorityError]=useState(''), [priorityLoading,setPriorityLoading]=useState(true);
  const priorityRequest=useRef(0);
  const loadPriorities=useCallback(async()=>{const request=++priorityRequest.current;setPriorities(null);setPriorityError('');setPriorityLoading(true);try{const result=await api<Priorities>('/api/work-priorities');if(request===priorityRequest.current)setPriorities(result);}catch(e){if(request===priorityRequest.current)setPriorityError(e instanceof ApiError && e.message?e.message:'حاول تاني.');}finally{if(request===priorityRequest.current)setPriorityLoading(false);}},[]);
  useEffect(()=>{void loadPriorities();return()=>{priorityRequest.current++;};},[loadPriorities]);
  const fieldAlerts=alerts.filter(a=>a.code!=='orders_awaiting_pricing');
  return <section className="page agent-insights"><header className="page-head"><div><h2>المساعد الذكي</h2><p className="muted">أولويات الشغل المجمّعة من زيارات الفريق وتنبيهات الميدان؛ المساعد لا ينفّذ عمليات من نفسه.</p></div><button className="btn ghost sm" onClick={()=>{void loadPriorities();}} disabled={priorityLoading}>تحديث الأولويات</button></header>
    <details className="panel" open><summary><strong>أولويات الشغل الحالية</strong></summary>{priorityError&&<p className="error" role="alert">تعذر تحميل الأولويات. {priorityError}</p>}{priorityLoading?<p className="muted">جارٍ تحميل الأولويات…</p>:priorities&&<>
      <h3>الميدان</h3><p>{formatNumber(priorities.openVisitCount)} زيارة مفتوحة · {formatNumber(fieldAlerts.length)} تنبيه ميداني حالي.</p>{fieldAlerts.length>0&&<ul>{fieldAlerts.slice(0,5).map(a=><li key={a.id}>{a.repName?`${a.repName}: `:''}{a.title}</li>)}</ul>}
      {priorities.openVisits.length>0&&<ul>{priorities.openVisits.slice(0,5).map(v=><li key={v.id}>{v.repName} عند {v.customerName} · {ago(v.checkedInAt)}</li>)}</ul>}
      <div className="filters"><button className="btn ghost sm" onClick={()=>onNavigate('reports')}>افتح الزيارات والتقارير</button><button className="btn ghost sm" onClick={()=>onNavigate('live')}>افتح المتابعة والتنبيهات</button></div>
    </>}</details>
  </section>;
}
