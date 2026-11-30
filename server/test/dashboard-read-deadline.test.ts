import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const helper = readFileSync(fileURLToPath(new URL('../../dashboard/src/readDeadline.ts',import.meta.url)),'utf8').replace('30_000','15');
const bundle=await build({entryPoints:[fileURLToPath(new URL('../../dashboard/src/api.ts',import.meta.url))],bundle:true,platform:'node',format:'cjs',write:false,plugins:[{name:'short-deadline',setup(b){b.onResolve({filter:/^\.\/readDeadline$/},()=>({path:'deadline',namespace:'test'}));b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:helper,loader:'ts'}));}}]});
function load(fetch:typeof globalThis.fetch){
  const values=new Map<string,string>();const events:string[]=[];
  const c:any={module:{exports:{}},exports:{},fetch,setTimeout,clearTimeout,AbortController,DOMException,Headers,Event,
    localStorage:{getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>values.set(k,v),removeItem:(k:string)=>values.delete(k)},
    window:{dispatchEvent:(e:Event)=>{events.push(e.type);return true;}}};
  c.globalThis=c;vm.runInNewContext(bundle.outputFiles[0].text,c);c.module.exports.setToken('owner');return {api:c.module.exports,values,events};
}

test('timed out read ignores a late unauthorized response even if fetch ignores abort',async()=>{
  let release!:(r:Response)=>void;const c=load(async()=>new Promise(resolve=>{release=resolve;}));
  await assert.rejects(c.api.api('/api/example'),(error:any)=>error.code==='READ_TIMEOUT' && error.status===0);
  release(new Response('{"error":"expired"}',{status:401,headers:{'content-type':'application/json'}}));
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(c.values.get('mandoub.token'),'owner');assert.deepEqual(c.events,[]);
});

test('read deadline includes response body, but never times out or retries writes',async()=>{
  let calls=0;const c=load(async (_path, init)=>{calls++;
    if(init?.method==='POST'){await new Promise(resolve=>setTimeout(resolve,30));return new Response('{"ok":true}',{headers:{'content-type':'application/json'}});}
    return {ok:true,status:200,headers:new Headers({'content-type':'application/json'}),json:()=>new Promise(()=>{})} as unknown as Response;
  });
  await assert.rejects(c.api.api('/api/overview'),(error:any)=>error.code==='READ_TIMEOUT');
  const result=await c.api.post('/api/sales',{id:'same'});assert.equal(result.ok,true);assert.equal(calls,2);
});

test('explicit caller cancellation stays AbortError even if fetch ignores abort',async()=>{
  let calls=0;const c=load(async()=>{calls++;return new Promise(()=>{});});
  const controller=new AbortController();const pending=c.api.api('/api/stock',{signal:controller.signal});controller.abort();
  await assert.rejects(pending,(error:any)=>error.name==='AbortError');assert.equal(calls,1);
  const already=new AbortController();already.abort();
  await assert.rejects(c.api.api('/api/stock',{signal:already.signal}),(error:any)=>error.name==='AbortError');assert.equal(calls,1);
});

test('a fetch that honors abort is still reported as a timeout',async()=>{
  const c=load(async (_path,init)=>new Promise((_resolve,reject)=>init?.signal?.addEventListener('abort',()=>reject(new DOMException('aborted','AbortError')))));
  await assert.rejects(c.api.api('/api/overview'),(error:any)=>error.code==='READ_TIMEOUT');
});

test('download deadline covers headers and ignores a late unauthorized response',async()=>{
 let release!:(response:Response)=>void;
 const c=load(async()=>new Promise(resolve=>{release=resolve;}));
 const pending=c.api.apiBlob('/api/sales/period-report.pdf');
 await assert.rejects(Promise.race([pending,new Promise((_resolve,reject)=>setTimeout(()=>reject(new Error('download remained stuck')),100))]),(error:any)=>error.code==='READ_TIMEOUT');
 release(new Response('{"error":"expired"}',{status:401,headers:{'content-type':'application/json'}}));
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(c.values.get('mandoub.token'),'owner');assert.deepEqual(c.events,[]);
});

test('download deadline includes file body and preserves explicit cancellation',async()=>{
 let calls=0;
 const c=load(async()=>{calls++;return {ok:true,status:200,headers:new Headers({'content-type':'application/pdf'}),blob:()=>new Promise(()=>{})} as unknown as Response;});
 await assert.rejects(Promise.race([c.api.apiBlob('/api/report.pdf'),new Promise((_resolve,reject)=>setTimeout(()=>reject(new Error('body remained stuck')),100))]),(error:any)=>error.code==='READ_TIMEOUT');
 const controller=new AbortController(),pending=c.api.apiBlob('/api/report.pdf',{signal:controller.signal});controller.abort();
 await assert.rejects(Promise.race([pending,new Promise((_resolve,reject)=>setTimeout(()=>reject(new Error('cancellation remained stuck')),100))]),(error:any)=>error.name==='AbortError');
 const already=new AbortController();already.abort();await assert.rejects(c.api.apiBlob('/api/report.pdf',{signal:already.signal}),(error:any)=>error.name==='AbortError');assert.equal(calls,2);
});

test('download helper does not impose a read timeout on a non-read request',async()=>{
 let calls=0;const c=load(async()=>{calls++;await new Promise(resolve=>setTimeout(resolve,35));return new Response('ok');});
 const blob=await c.api.apiBlob('/api/example',{method:'POST'});assert.equal(await blob.text(),'ok');assert.equal(calls,1);
});
