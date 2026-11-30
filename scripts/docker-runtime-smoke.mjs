#!/usr/bin/env node
// Run only inside an isolated, newly created Docker test container with its own empty /data.
// This writes customers, stock and a sale. Never run against a real installation.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

if (process.env.CI_DOCKER_SMOKE !== '1' || !process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD) {
  throw new Error('Refusing to run: use only a disposable container, with CI_DOCKER_SMOKE=1 and test admin credentials.');
}
const base=`http://127.0.0.1:${Number(process.env.PORT || 3000)}`;
let ready=false;
for(let i=0;i<60;i++){
  try {const r=await fetch(`${base}/api/health`,{signal:AbortSignal.timeout(1000)});if(r.ok && (await r.json()).ok===true){ready=true;break;}}catch { /* server may still be starting */ }
  await delay(1000);
}
assert.ok(ready,'container did not become healthy within 60 seconds');
let token='';
async function json(method,path,body,expected=200){
 const res=await fetch(`${base}${path}`,{method,headers:{'Content-Type':'application/json','X-Mandoub-Client':'admin',...(token?{'X-Mandoub-Token':token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(10000)});
 const text=await res.text();assert.equal(res.status,expected,`${method} ${path}: ${res.status} ${text}`);return JSON.parse(text);
}
const login=await json('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});
token=login.token;assert.ok(token,'missing test login token');
const agent=await json('GET','/api/agent/status');assert.equal(agent.ready,true,'agent skills are missing');assert.ok(agent.skills.some(s=>s.id==='elhelp-agent-core'),'core skill is missing');
const warehouse=(await json('POST','/api/warehouse/warehouses',{name:'مخزن اختبار Docker'},201)).warehouse;
const customer=(await json('POST','/api/customers',{name:'عميل اختبار Docker'},201)).customer;
const product=(await json('POST','/api/warehouse/products',{name:'صنف اختبار Docker',category:'other',unit:'عبوة'},201)).product;
await json('POST','/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product.id,toWarehouseId:warehouse.id,qty:2},201);
const id=randomUUID();await json('POST','/api/sales',{id,customerId:customer.id,warehouseId:warehouse.id,paid:0,lines:[{productId:product.id,qty:1,price:5}]},201);
const detail=await json('GET',`/api/sales/corrections/sale/${id}`);
const response=await fetch(`${base}/api/sales/invoice/${id}/pdf?version=${encodeURIComponent(detail.version)}`,{headers:{'X-Mandoub-Client':'admin','X-Mandoub-Token':token},signal:AbortSignal.timeout(15000)});
assert.equal(response.status,200,`invoice PDF status ${response.status}`);assert.match(response.headers.get('content-type')||'',/^application\/pdf/);
assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0,5).toString(),'%PDF-');
console.log('Docker runtime smoke: health, agent skills and invoice PDF passed.');
