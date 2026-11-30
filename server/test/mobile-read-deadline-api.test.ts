import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const mocks:Record<string,string> = {
  'expo-constants':'export default {expoConfig:{extra:{apiUrl:"https://test.invalid"}}};',
  'react-native':'export const Platform={OS:"web"};',
  '../modules/offline-boot-identity':'export function getBootInfo(){return globalThis.__bootInfo??{id:"test-boot",elapsedMs:1}};',
  './storage':'export const getToken=async()=>globalThis.__token;export const setToken=async v=>{globalThis.__token=v};export const clearTokenIfMatches=async v=>{if(globalThis.__token===v)globalThis.__token=null};export const getOfflineSession=async token=>globalThis.__offlineSession?.token===token?globalThis.__offlineSession:null;export const updateOfflineSessionExpiry=async(token,expiresAt,remainingMs)=>{if(globalThis.__offlineSession?.token===token){globalThis.__offlineSession.expiresAt=expiresAt;globalThis.__offlineSession.expiresAtMonotonicMs=(globalThis.__bootInfo??{elapsedMs:1}).elapsedMs+remainingMs}};export const saveOfflineSession=async(user,token,expiresAt)=>{globalThis.__offlineSession={user,token,expiresAt}};export const updateOfflineSessionUser=async()=>{};',
  './readDeadline':readFileSync(fileURLToPath(new URL('../../mobile/src/readDeadline.ts',import.meta.url)),'utf8').replace('30_000','15'),
};
const bundle=await build({entryPoints:[fileURLToPath(new URL('../../mobile/src/api.ts',import.meta.url))],bundle:true,platform:'node',format:'cjs',write:false,plugins:[{name:'mocks',setup(b){b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'mock'}:null);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:a.path==='./readDeadline'?'ts':'js'}));}}]});
function load(fetch:typeof globalThis.fetch,shortenTimers=false){
  const timer=shortenTimers?(callback:TimerHandler,delay?:number)=>setTimeout(callback,Math.min(delay??0,15)):setTimeout;
  const c:any={module:{exports:{}},exports:{},__token:'saved-token',fetch,setTimeout:timer,clearTimeout,AbortController};c.globalThis=c;
  vm.runInNewContext(bundle.outputFiles[0].text,c);return c;
}

test('a late 401 after a read timeout cannot invalidate the saved session',async()=>{
  let release!:(r:Response)=>void;
  const c=load(async()=>new Promise<Response>(resolve=>{release=resolve;}));
  await assert.rejects(c.module.exports.get('/api/example'),(e:any)=>e.status===0);
  release(new Response('{"error":"expired"}',{status:401,headers:{'content-type':'application/json'}}));
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(c.__token,'saved-token');
});

test('a slow write is not aborted or automatically retried by the read deadline',async()=>{
  let calls=0;
  const c=load(async()=>{calls++;await new Promise(resolve=>setTimeout(resolve,30));return new Response('{"ok":true}',{status:200,headers:{'content-type':'application/json'}});});
  const result=await c.module.exports.post('/api/orders',{id:'same-id'});
  assert.equal(result.ok,true);assert.equal(calls,1);
});

test('a read with headers but a stalled body still times out',async()=>{
  const c=load(async()=>({ok:true,status:200,headers:new Headers({'content-type':'application/json'}),json:()=>new Promise(()=>{})} as unknown as Response));
  await assert.rejects(c.module.exports.get('/api/example'),(e:any)=>e.status===0);
});

test('logout clears the local token without waiting for a stalled server request',async()=>{
  let init:RequestInit|undefined;
  const c=load(async(_url,request)=>{init=request;return new Promise<Response>(()=>{});},true);
  await c.module.exports.logout();
  assert.equal(c.__token,null);
  assert.equal(init?.method,'POST');
  assert.equal((init?.headers as Record<string,string>)['X-Mandoub-Token'],'saved-token');
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal((init?.signal as AbortSignal).aborted,true);
});

test('authenticated responses retain the server-verified expiry for offline access',async()=>{
  const expiry=Date.now()+900000;
  const c=load(async()=>new Response('{"ok":true}',{headers:new Headers({'content-type':'application/json','X-Mandoub-Session-Expires-At':String(expiry),'X-Mandoub-Session-Remaining-Ms':'900000'})}));
  c.__offlineSession={version:2,token:'saved-token',bootId:'test-boot',expiresAtMonotonicMs:500000,expiresAt:Date.now()+500000,user:{id:'owner'}};
  await c.module.exports.get('/api/example');
  assert.equal(c.__offlineSession.expiresAt,expiry);
});

test('an expired cached session blocks requests instead of permitting offline reuse',async()=>{
  let calls=0;
  const c=load(async()=>{calls++;return new Response('{}');});
  c.__bootInfo={id:'test-boot',elapsedMs:500};
  c.__offlineSession={version:2,token:'saved-token',bootId:'test-boot',expiresAtMonotonicMs:499,expiresAt:Date.now()+500000,user:{id:'owner'}};
  const error=await c.module.exports.get('/api/example').catch((e:unknown)=>e);
  assert.equal(error.status,401);assert.equal(error.code,'SESSION_EXPIRED');assert.equal(calls,0);assert.equal(c.__token,null);
});

test('an order timeout is uncertain, keeps the original ID for its outbox caller, and ignores late 401',async()=>{
  let release!:(r:Response)=>void;let calls=0;let sent:any;
  const c=load(async (_url, init)=>{calls++;sent=JSON.parse(String(init?.body));return new Promise<Response>(resolve=>{release=resolve;});});
  const order={id:'order-123',customerId:'customer',notes:'',recommendation:'recommended',lines:[],send:true};
  const error=await c.module.exports.createOrder(order).catch((e:unknown)=>e);
  assert.equal(error.status,0);assert.match(error.message,/قد تكون العملية وصلت/);assert.equal(calls,1);assert.equal(sent.id,order.id);
  release(new Response('{"error":"expired"}',{status:401,headers:{'content-type':'application/json'}}));
  await new Promise(resolve=>setTimeout(resolve,10));assert.equal(c.__token,'saved-token');
});

test('other write endpoints are not opted into the order deadline',async()=>{
  let calls=0;const c=load(async(_url,init)=>{calls++;assert.deepEqual(JSON.parse(String(init?.body)),{shiftId:'shift-1'});await new Promise(resolve=>setTimeout(resolve,30));return new Response('{"ok":true,"shiftId":"shift-1"}',{headers:{'content-type':'application/json'}});});
  const result=await c.module.exports.stopShift('shift-1');assert.equal(result.ok,true);assert.equal(calls,1);
});

test('a GPS batch times out without invalidating the session on a late response',async()=>{
  let release!:(r:Response)=>void;let sent:any;let calls=0;
  const c=load(async (_url, init)=>{calls++;sent=JSON.parse(String(init?.body));return new Promise<Response>(resolve=>{release=resolve;});});
  const point={id:'same-gps-id',shiftId:'shift',lat:31.2,lng:29.9,accuracy:8,speed:null,heading:null,battery:null,recordedAt:123};
  const error=await c.module.exports.pushLocations([point]).catch((e:unknown)=>e);
  assert.equal(error.status,0);assert.equal(sent.points[0].id,point.id);assert.equal(calls,1);
  release(new Response('{"error":"expired"}',{status:401,headers:{'content-type':'application/json'}}));
  await new Promise(resolve=>setTimeout(resolve,10));assert.equal(c.__token,'saved-token');
});

for (const [method, input] of [
  ['sendReport', {id:'same-report',type:'note',title:'تقرير',body:'',customer:'',amount:null,location:null}],
  ['sendDailyReport', {id:'same-daily',version:1,reportDate:'2026-01-01'}],
] as const) {
  test(`${method} times out without retrying and cannot clear a session on a late 401`,async()=>{
    let release!:(r:Response)=>void;let calls=0;let sent:any;
    const c=load(async (_url, init)=>{calls++;sent=JSON.parse(String(init?.body));return new Promise<Response>(resolve=>{release=resolve;});});
    const waiting=c.module.exports[method](input).then(()=>null,(e:unknown)=>e);
    const result=await Promise.race([waiting,new Promise(resolve=>setTimeout(()=>resolve('not bounded'),100))]);
    if(result==='not bounded'){release(new Response('{"ok":true}',{headers:{'content-type':'application/json'}}));await waiting;assert.fail('write did not time out');}
    assert.equal(result.status,0);assert.match(result.message,/قد تكون العملية وصلت/);assert.equal(calls,1);assert.equal(sent.id,input.id);
    release(new Response('{"error":"expired"}',{status:401,headers:{'content-type':'application/json'}}));
    await new Promise(resolve=>setTimeout(resolve,10));assert.equal(c.__token,'saved-token');
  });
}

test('shift stop requires confirmation for the requested shift before the phone stops tracking',async()=>{
  for (const value of [{ok:true}, {ok:true,shiftId:'another-shift'}, null]) {
    const c=load(async()=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}}));
    const error=await c.module.exports.stopShift('shift-1').catch((e:unknown)=>e);
    assert.equal(error.code,'SHIFT_CONFIRMATION_UNCERTAIN');
  }
});
