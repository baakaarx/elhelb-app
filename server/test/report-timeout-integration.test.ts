import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { localDate } from '../src/geo.js';
import { deliverReportSafely } from '../../mobile/src/reportDelivery.js';
import { replayOutboxActions } from '../../mobile/src/outboxReplay.js';
import type { OutboxItem } from '../../mobile/src/types.js';

const mocks:Record<string,string>={
 'expo-constants':'export default {expoConfig:{extra:{apiUrl:"https://test.invalid"}}};',
 'react-native':'export const Platform={OS:"web"};',
 '../modules/offline-boot-identity':'export function getBootInfo(){return {id:"test-boot",elapsedMs:1}};',
 './storage':'export const getToken=async()=>globalThis.__token;export const setToken=async v=>{globalThis.__token=v};export const clearTokenIfMatches=async v=>{if(globalThis.__token===v)globalThis.__token=null};export const getOfflineSession=async()=>null;export const saveOfflineSession=async()=>{};export const updateOfflineSessionExpiry=async()=>{};export const updateOfflineSessionUser=async()=>{};',
 './readDeadline':readFileSync(fileURLToPath(new URL('../../mobile/src/readDeadline.ts',import.meta.url)),'utf8').replace('30_000','400'),
};
const bundle=await build({entryPoints:[fileURLToPath(new URL('../../mobile/src/api.ts',import.meta.url))],bundle:true,platform:'node',format:'cjs',write:false,plugins:[{name:'mocks',setup(b){b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'mock'}:null);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:a.path==='./readDeadline'?'ts':'js'}));}}]});
const instance=createApp({dbPath:':memory:',production:false,adminEmail:'timeout-report@test.local',adminPassword:'Password12345!',loginRateLimit:{windowMs:60000,limit:5000}});
const client=request(instance.app);test.after(async()=>instance.close());
const admin=(await client.post('/api/auth/login').send({email:'timeout-report@test.local',password:'Password12345!'})).body.token;
async function makeRep(){const email=`${randomUUID()}@test.local`,password='Password12345!';assert.equal((await client.post('/api/reps').set('Authorization',`Bearer ${admin}`).send({name:'مهندس تجربة',email,password,region:'الاسكندرية'})).status,201);return (await client.post('/api/auth/login').send({email,password})).body.token as string;}
const quick=()=>({id:randomUUID(),type:'note' as const,title:'تقرير اختبار',body:'تفاصيل',customer:'عميل',amount:null,location:null});
const daily=()=>({id:randomUUID(),version:1 as const,engineerName:'مهندس تجربة',reportDate:localDate('Africa/Cairo'),leftAt:'',returnedAt:'',circumstances:'',signedName:'مهندس تجربة',confirmed:true as const,location:null,visits:[{customerName:'عميل اختبار',governorate:'',district:'',village:'',phone:'',areaFeddan:null,crops:'',recommendations:'',outcome:''}]});

for(const kind of ['report','daily-report'] as const) for(const deleted of [false,true]){
 test(`${kind}: timeout followed by ${deleted?'office deletion':'retry'} keeps original ID and never duplicates`,async()=>{
  const token=await makeRep(),body=kind==='report'?quick():daily(),path=kind==='report'?'/api/reports':'/api/daily-reports';
  let row:OutboxItem|undefined,release!:(r:Response)=>void,firstResponse:Response|undefined;const ids:string[]=[];let duplicate=false;
  const fetcher=async (url:string,init:RequestInit)=>{
   assert.ok(row,'save must finish before the first request');
   const sent=JSON.parse(String(init.body));ids.push(sent.id);assert.equal(new URL(url).pathname,path);
   const result=await client.post(path).set(init.headers as Record<string,string>).send(sent);
   const response=new Response(JSON.stringify(result.body),{status:result.status,headers:{'content-type':'application/json'}});
   if(ids.length===1){assert.equal(result.status,201);firstResponse=response;return await new Promise<Response>(resolve=>{release=resolve;});}
   assert.equal(result.status,deleted?409:200);duplicate=result.body.duplicate===true;return response;
  };
  const c:any={module:{exports:{}},exports:{},__token:token,fetch:fetcher,setTimeout,clearTimeout,AbortController};c.globalThis=c;vm.runInNewContext(bundle.outputFiles[0].text,c);
  const send=(value:any)=>kind==='report'?c.module.exports.sendReport(value,token):c.module.exports.sendDailyReport(value,token);
  const initial=await deliverReportSafely(body,{save:async value=>{row={key:value.id,kind,payload:JSON.stringify(value),createdAt:1,attempts:0,rejected:false};},send,remove:async()=>{row=undefined;}});
  assert.deepEqual(initial,{status:'queued',reason:'connection'});assert.ok(firstResponse);assert.equal(row?.key,body.id);
  if(deleted) assert.equal((await client.delete(`${path}/${body.id}`).set('Authorization',`Bearer ${admin}`)).status,200);
  const q={remove:async()=>{row=undefined;},bump:async()=>{if(row)row.attempts++;},reject:async()=>{if(row)row.rejected=true;},unreject:async()=>{if(row)row.rejected=false;}};
  const replay=await replayOutboxActions([row!],q,{report:send,dailyReport:send,checkIn:async()=>{},checkOut:async()=>{},createOrder:async()=>{}});
  assert.equal(replay.sent,deleted?0:1);
  if(deleted){assert.equal(row?.key,body.id);assert.equal(row?.rejected,true);assert.equal(row?.payload,JSON.stringify(body));assert.ok(replay.notice);}else{assert.equal(row,undefined);assert.ok(duplicate);}
  assert.deepEqual(ids,[body.id,body.id]);
  assert.equal(instance.store.get(`SELECT COUNT(*) AS n FROM ${kind==='report'?'reports':'daily_reports'} WHERE id=?`,body.id)?.n,deleted?0:1);
  release(firstResponse!);
 });
}
