import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

// Simulates SecureStore, not a real Android background process or a power-loss durability test.
async function setup() {
 const mocks: Record<string,string> = {
  'react-native': `export const Platform={OS:'android'}`,
  '../modules/offline-boot-identity': `export function getBootInfo(){return {id:'test-boot',elapsedMs:1}}`,
  'expo-secure-store': `export async function getItemAsync(k){if(globalThis.failRead)throw Error('read failed');return globalThis.data.get(k)??null} export async function setItemAsync(k,v){if(globalThis.failWrite)throw Error('write failed');globalThis.data.set(k,v)} export async function deleteItemAsync(k){globalThis.data.delete(k)}`,
 };
 const result=await build({entryPoints:[fileURLToPath(new URL('../../mobile/src/storage.ts',import.meta.url))],bundle:true,platform:'node',format:'cjs',write:false,plugins:[{name:'storage-mocks',setup(b){b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'mock'}:null);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:'js'}));}}]});
 const ctx:any={data:new Map(),module:{exports:{}},exports:{},Promise,JSON,globalThis:null}; ctx.globalThis=ctx;
 vm.runInNewContext(result.outputFiles[0].text,ctx);return ctx;
}

test('legacy shift remains intact; a new owner and shift share one stored record',async()=>{
 const c=await setup(), s=c.module.exports;
 c.data.set('mandoub_active_shift','old-shift'); c.data.set('mandoub_active_user','old-owner');
 assert.equal(await s.getTrackingBinding(),undefined);
 await s.setTrackingBinding({shiftId:'new-shift',ownerId:'new-owner'});
 const b=await s.getTrackingBinding(); assert.equal(b.shiftId,'new-shift');assert.equal(b.ownerId,'new-owner');
 assert.equal(c.data.get('mandoub_active_shift'),'old-shift','legacy hint was not erased');
 await s.setTrackingBinding(null);
 assert.equal(await s.getTrackingBinding(),null,'a stopped session must not fall back to old hints');
});

test('corrupt or unreadable binding does not activate legacy fallback; write failure propagates',async()=>{
 const c=await setup(), s=c.module.exports;
 c.data.set('mandoub_tracking_binding_v1','not-json');assert.equal(await s.getTrackingBinding(),null);
 c.data.set('mandoub_tracking_binding_v1',JSON.stringify({version:1,shiftId:'only-shift'}));assert.equal(await s.getTrackingBinding(),null);
 c.failRead=true;assert.equal(await s.getTrackingBinding(),null);
 c.failRead=false;c.failWrite=true;
 await assert.rejects(s.setTrackingBinding({shiftId:'shift',ownerId:'owner'}),/write failed/);
});

test('old logout cleanup cannot erase a newer offline session or its field cache',async()=>{
 const c=await setup(), s=c.module.exports;
 const expiresAt=Date.now()+60_000;
 await s.saveOfflineSession({id:'owner'},'old-token',expiresAt);
 // One key per section plus the marker that makes a partial write read as absent.
 c.data.set('mandoub_field_cache_v1_owner_summary','null');
 c.data.set('mandoub_field_cache_v1_owner_visits','[]');
 c.data.set('mandoub_field_cache_v1_owner_customers','[]');
 c.data.set('mandoub_field_cache_v1_owner_products','[]');
 c.data.set('mandoub_field_cache_v1_owner_version','v1');
 await s.saveOfflineSession({id:'owner'},'new-token',expiresAt);
 await s.clearOfflineSession('owner','old-token');
 assert.equal((await s.getOfflineSession('new-token')).token,'new-token');
 assert.equal(c.data.get('mandoub_field_cache_v1_owner_customers'),'[]','the cache of the newer session is untouched');
});

test('logout can clear its captured offline session when the API token is already absent',async()=>{
 const c=await setup(), s=c.module.exports;
 await s.saveOfflineSession({id:'owner'},'cached-token',Date.now()+60_000);
 // One key per section plus the marker that makes a partial write read as absent.
 c.data.set('mandoub_field_cache_v1_owner_summary','null');
 c.data.set('mandoub_field_cache_v1_owner_visits','[]');
 c.data.set('mandoub_field_cache_v1_owner_customers','[]');
 c.data.set('mandoub_field_cache_v1_owner_products','[]');
 c.data.set('mandoub_field_cache_v1_owner_version','v1');
 const captured=await s.getOfflineSession();
 await s.setToken(null);
 await s.clearOfflineSession('owner',captured.token);
 assert.equal(await s.getOfflineSession(),null);
 assert.equal(c.data.has('mandoub_field_cache_v1_owner_customers'),false);
 assert.equal(c.data.has('mandoub_field_cache_v1_owner_version'),false,'the marker goes too, so nothing reads as a cache');
});
