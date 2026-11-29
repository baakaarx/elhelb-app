import test from 'node:test';
import assert from 'node:assert/strict';
import { api, post, setToken } from '../../dashboard/src/api.js';

const values=new Map<string,string>();
const storage={getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value),removeItem:(key:string)=>values.delete(key)};
Object.defineProperty(globalThis,'localStorage',{value:storage,configurable:true});
const events:string[]=[];
Object.defineProperty(globalThis,'window',{value:{dispatchEvent:(event:Event)=>{events.push(event.type);return true;}},configurable:true});
const oldFetch=globalThis.fetch;
test.after(()=>{globalThis.fetch=oldFetch;});
const unauthorized=()=>new Response(JSON.stringify({error:'expired'}),{status:401,headers:{'content-type':'application/json'}});

test('a delayed unauthorized reply cannot erase a newer dashboard session',async()=>{
 let resolve!:(response:Response)=>void;
 globalThis.fetch=(()=>new Promise<Response>(r=>resolve=r)) as typeof fetch;
 setToken('old');events.length=0;
 const pending=api('/api/overview').catch(error=>error);
 setToken('new');resolve(unauthorized());
 const error=await pending;
 assert.equal(storage.getItem('mandoub.token'),'new');
 assert.notEqual(error.status,401);
 assert.equal(events.length,0);
});

test('a changed shared token cannot silently send a stale dashboard operation as the new account',async()=>{
 let calls=0; globalThis.fetch=(async()=>{calls++;return new Response('{}',{headers:{'content-type':'application/json'}});}) as typeof fetch;
 setToken('owner-a'); storage.setItem('mandoub.token','owner-b');
 const error=await post('/api/sales/receipts',{amount:10}).catch(e=>e);
 assert.equal(calls,0);
 assert.equal(error.code,'SESSION_CHANGED');
 assert.equal(storage.getItem('mandoub.token'),'owner-b');
});

test('a failed login does not clear an unrelated active token',async()=>{
 globalThis.fetch=(async()=>unauthorized()) as typeof fetch;
 setToken('existing');events.length=0;
 await assert.rejects(post('/api/auth/login',{email:'x',password:'wrong'}));
 assert.equal(storage.getItem('mandoub.token'),'existing');assert.equal(events.length,0);
});

test('a successful response from an old session is not applied to the new one',async()=>{
 let resolve!:(response:Response)=>void; globalThis.fetch=(()=>new Promise<Response>(r=>resolve=r)) as typeof fetch;
 setToken('old-success');const pending=api('/api/overview').catch(error=>error);
 setToken('new-success');resolve(new Response(JSON.stringify({private:'old'}),{headers:{'content-type':'application/json'}}));
 const error=await pending; assert.equal(error.code,'STALE_SESSION_RESPONSE');assert.equal(storage.getItem('mandoub.token'),'new-success');
});

test('an unauthorized response for the current session still clears it',async()=>{
 globalThis.fetch=(async()=>unauthorized()) as typeof fetch;setToken('expired');events.length=0;
 const error=await api('/api/overview').catch(e=>e);
 assert.equal(error.status,401);assert.equal(storage.getItem('mandoub.token'),null);assert.deepEqual(events,['mandoub:auth-required']);
});

test('a pending logout does not clear a newer session',async()=>{
 const {logout}=await import('../../dashboard/src/session.js');
 let resolve!:(response:Response)=>void;globalThis.fetch=(()=>new Promise<Response>(r=>resolve=r)) as typeof fetch;
 setToken('logout-old');const pending=logout();setToken('logout-new');
 resolve(new Response('{}',{headers:{'content-type':'application/json'}}));
 assert.equal(await pending,false);assert.equal(storage.getItem('mandoub.token'),'logout-new');
});

test('an old login response cannot replace a newer session',async()=>{
 const {login}=await import('../../dashboard/src/session.js');
 let resolve!:(response:Response)=>void;globalThis.fetch=(()=>new Promise<Response>(r=>resolve=r)) as typeof fetch;
 setToken('login-before');const pending=login('old@example.test','password').catch(e=>e);
 setToken('login-new');resolve(new Response(JSON.stringify({token:'late-login',user:{id:'old'}}),{headers:{'content-type':'application/json'}}));
 const error=await pending;assert.equal(error.code,'STALE_SESSION_RESPONSE');assert.equal(storage.getItem('mandoub.token'),'login-new');
});
