import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {build} from 'esbuild';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const helper=readFileSync(fileURLToPath(new URL('../../dashboard/src/readDeadline.ts',import.meta.url)),'utf8').replace('30_000','15');
const bundle=await build({entryPoints:[fileURLToPath(new URL('../../dashboard/src/api.ts',import.meta.url))],bundle:true,platform:'node',format:'cjs',write:false,plugins:[{name:'short-deadline',setup(b){b.onResolve({filter:/^\.\/readDeadline$/},()=>({path:'deadline',namespace:'test'}));b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:helper,loader:'ts'}));}}]});
function load(fetch:typeof globalThis.fetch){const values=new Map<string,string>(),events:string[]=[];const c:any={module:{exports:{}},exports:{},fetch,setTimeout,clearTimeout,AbortController,DOMException,Headers,Event,localStorage:{getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>values.set(k,v),removeItem:(k:string)=>values.delete(k)},window:{dispatchEvent:(e:Event)=>events.push(e.type)}};c.globalThis=c;vm.runInNewContext(bundle.outputFiles[0].text,c);c.module.exports.setToken('owner');return {api:c.module.exports,values,events};}

test('explicitly persisted writes time out without retry or clearing the session on a late 401',async()=>{
 let release!:(r:Response)=>void,calls=0;const c=load(async()=>{calls++;return new Promise(resolve=>{release=resolve;});});
 await assert.rejects(c.api.postSaved('/api/sales',{id:'same'}),(e:any)=>e.code==='WRITE_TIMEOUT'&&e.status===0);
 assert.equal(calls,1);release(new Response('{"error":"expired"}',{status:401,headers:{'content-type':'application/json'}}));
 await new Promise(resolve=>setTimeout(resolve,20));assert.equal(c.values.get('mandoub.token'),'owner');assert.deepEqual(c.events,[]);
});
test('write timeout includes reading body and a normal response still succeeds',async()=>{
 let calls=0;const c=load(async()=>{calls++;if(calls===1)return {ok:true,status:200,headers:new Headers({'content-type':'application/json'}),json:()=>new Promise(()=>{})} as unknown as Response;return new Response('{"ok":true}',{headers:{'content-type':'application/json'}});});
 await assert.rejects(c.api.postSaved('/api/sales',{id:'same'}),(e:any)=>e.code==='WRITE_TIMEOUT');
 assert.equal((await c.api.postSaved('/api/sales',{id:'same'})).ok,true);assert.equal(calls,2);
});
