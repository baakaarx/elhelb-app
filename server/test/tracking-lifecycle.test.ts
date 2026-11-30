import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

// Native APIs are deliberately simulated: this is not an Android background-service test.
const mocks: Record<string,string> = {
 'react-native': `export const Platform={OS:'android'}`,
 'expo-battery': `export async function getBatteryLevelAsync(){if(globalThis.__track.delayBattery) await new Promise(resolve=>globalThis.__track.releaseBattery=resolve);return 1}`,
 'expo-location': `export const Accuracy={High:1}; export const watchPositionAsync=(_opts,callback)=>new Promise((resolve,reject)=>{if(globalThis.__track.failWatch){reject(Error('watch failed'));return}globalThis.__track.callback=callback;globalThis.__track.release=()=>{globalThis.__track.watcher=true;resolve({remove(){if(globalThis.__track.failRemove)throw Error('remove failed');globalThis.__track.watcher=false}})}}); export const getForegroundPermissionsAsync=async()=>({status:'granted'}); export const getBackgroundPermissionsAsync=getForegroundPermissionsAsync; export const requestForegroundPermissionsAsync=getForegroundPermissionsAsync; export const requestBackgroundPermissionsAsync=getForegroundPermissionsAsync; export const hasStartedLocationUpdatesAsync=async()=>{if(globalThis.__track.failStatus)throw Error('status failed');return globalThis.__track.background}; export const startLocationUpdatesAsync=async()=>{globalThis.__track.background=true}; export const stopLocationUpdatesAsync=async()=>{if(globalThis.__track.failStop)throw Error('OS stop failed');globalThis.__track.background=false}`,
 'expo-task-manager': `export const isTaskDefined=()=>false;export const defineTask=(_,fn)=>{globalThis.__task=fn}`,
 './storage': `export async function setActiveShift(id){if(id===null && globalThis.__track.delayStop) await new Promise(resolve=>{globalThis.__track.releaseStop=resolve}); globalThis.__track.shift=id} export async function getActiveShift(){return globalThis.__track.shift} export async function getActiveUserId(){return globalThis.__track.owner} export async function getTrackingBinding(){return globalThis.__track.binding} export async function setTrackingBinding(binding){if(globalThis.__track.failBinding)throw Error('binding storage failed');globalThis.__track.binding=binding} export async function hasActiveOfflineSession(_owner){return globalThis.__track.activeSession!==false} export async function lockExpiredDeviceSession(owner){if(owner!==globalThis.__track.owner||globalThis.__track.activeSession!==false)return false;globalThis.__track.lockedOwner=owner;globalThis.__track.binding=null;globalThis.__track.shift=null;globalThis.__track.owner=null;return true}`,
 './reports': `export async function enqueueLocation(point,owner){await Promise.resolve();globalThis.__track.points.push({...point,owner:owner??globalThis.__track.owner})} export async function flushOutbox(){}`,
 './location': `export const MAX_ACCURACY_M=120;export const metersBetween=()=>0`,
 './trackingAccuracy': `export const queueableAccuracy=()=>true`,
 './locationCache': `export const discardCachedFixForMockLocation=()=>{}`,
 './locationIntegrity': `export const announceMockLocation=()=>{};export const isMockedLocation=()=>false`,
 './device': `export async function getDeviceId(){return 'device'}`,
 './api': `export async function reportMockLocation(){}`,
};
async function load(file:string) {
 const result=await build({entryPoints:[fileURLToPath(new URL(`../../mobile/src/${file}.ts`,import.meta.url))],bundle:true,platform:'node',format:'cjs',write:false,plugins:[{name:'isolated-native',setup(b){b.onResolve({filter:/.*/},a=>mocks[a.path]!==undefined?{path:a.path,namespace:'mock'}:null);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:'js'}));}}]});
 const context:any={console,setTimeout,clearTimeout,Promise,Date,Math,globalThis:null,__track:{shift:null,owner:'old-user',watcher:false,background:false,points:[]},module:{exports:{}},exports:{}};
 context.globalThis=context; vm.runInNewContext(result.outputFiles[0].text,context); return context;
}
test('tracking start and stop serialize; stale operations do not take ownership',async()=>{
 const c=await load('tracking'), tracking=c.module.exports;
 let current=true; const start=tracking.startTracking('old',{background:true,isCurrent:()=>current});
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 current=false; const stop=tracking.stopTracking(); c.__track.release(); await Promise.all([start,stop]);
 assert.equal(c.__track.shift,null); assert.equal(c.__track.watcher,false); assert.equal(c.__track.background,false);
 c.__track.release=null; const second=tracking.startTracking('new',{background:true});
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 c.__track.release(); await second; await tracking.stopTracking(()=>false);
 assert.equal(c.__track.shift,'new'); assert.equal(c.__track.background,true);
 await tracking.stopTracking(); assert.equal(c.__track.shift,null); assert.equal(c.__track.background,false);
});
test('a delayed stop cannot erase or stop a newer tracking session',async()=>{
 const c=await load('tracking'), tracking=c.module.exports;
 const first=tracking.startTracking('old',{background:true});
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 c.__track.release(); await first;
 c.__track.delayStop=true; const stop=tracking.stopTracking();
 while(!c.__track.releaseStop) await new Promise(r=>setImmediate(r));
 c.__track.release=null; const next=tracking.startTracking('new',{background:true});
 assert.equal(c.__track.shift,'old');
 c.__track.delayStop=false; c.__track.releaseStop(); await stop;
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 c.__track.release(); await next;
 assert.equal(c.__track.shift,'new'); assert.equal(c.__track.watcher,true); assert.equal(c.__track.background,true);
 await tracking.stopTracking();
});
test('background heartbeat uses fix timestamps, including delayed batches',async()=>{
 const c=await load('trackingTask'); c.__track.shift='shift';
 const now=Date.now(), times=[now-180000,now-120000,now-60000];
 const locations=times.map(timestamp=>({timestamp,coords:{latitude:31,longitude:30,accuracy:10,speed:0,heading:0}})).reverse();
 await c.__task({data:{locations},error:null});
 assert.deepEqual(Array.from(c.__track.points,(p:any)=>p.recordedAt),times);
});

test('a delayed background fix stays bound to the owner at batch start',async()=>{
 const c=await load('trackingTask'); c.__track.shift='old-shift'; c.__track.owner='old-user'; c.__track.delayBattery=true;
 const pending=c.__task({data:{locations:[{timestamp:Date.now(),coords:{latitude:31,longitude:30,accuracy:10,speed:0,heading:0}}]},error:null});
 while(!c.__track.releaseBattery) await new Promise(r=>setImmediate(r));
 c.__track.owner='new-user'; c.__track.shift='new-shift'; c.__track.releaseBattery(); await pending;
 assert.ok(c.__track.points.every((p:any)=>p.owner !== 'new-user' || p.shiftId !== 'old-shift'));
});

test('a foreground fix already captured cannot be reassigned to a new login',async()=>{
 const c=await load('tracking'), tracking=c.module.exports;
 const start=tracking.startTracking('old-shift',{background:false,ownerId:'old-user'});
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 c.__track.release(); await start;
 c.__track.callback({timestamp:Date.now(),coords:{latitude:31,longitude:30,accuracy:10,speed:0,heading:0}});
 c.__track.owner='new-user';
 await new Promise(r=>setImmediate(r));
 assert.equal(c.__track.points.length,1); assert.equal(c.__track.points[0].owner,'old-user');
 await tracking.stopTracking();
});


test('a background batch uses the saved shift-owner binding, not independently changing session hints',async()=>{
 const c=await load('trackingTask');
 c.__track.binding={shiftId:'old-shift',ownerId:'old-user'};
 c.__track.shift='old-shift'; c.__track.owner='new-user';
 await c.__task({data:{locations:[{timestamp:Date.now(),coords:{latitude:31,longitude:30,accuracy:10,speed:0,heading:0}}]},error:null});
 assert.equal(c.__track.points.length,1);
 assert.equal(c.__track.points[0].shiftId,'old-shift');
 assert.equal(c.__track.points[0].owner,'old-user');
});

test('an explicitly stopped binding does not fall back to stale legacy hints',async()=>{
 const c=await load('trackingTask'); c.__track.binding=null;c.__track.shift='old-shift';c.__track.owner='old-user';
 await c.__task({data:{locations:[{timestamp:Date.now(),coords:{latitude:31,longitude:30,accuracy:10,speed:0,heading:0}}]},error:null});
 assert.equal(c.__track.points.length,0);
});

test('an expired owner is locked and background tracking stops before a fix is queued',async()=>{
 const c=await load('trackingTask');
 c.__track.binding={shiftId:'old-shift',ownerId:'old-user'};
 c.__track.shift='old-shift';c.__track.owner='old-user';c.__track.background=true;c.__track.activeSession=false;
 await c.__task({data:{locations:[{timestamp:Date.now(),coords:{latitude:31,longitude:30,accuracy:10,speed:0,heading:0}}]},error:null});
 assert.equal(c.__track.points.length,0);
 assert.equal(c.__track.lockedOwner,'old-user');
 assert.equal(c.__track.background,false);
 assert.equal(c.__track.owner,null);
});

test('a session expiring during a background batch blocks the remaining fixes',async()=>{
 const c=await load('trackingTask');
 c.__track.binding={shiftId:'old-shift',ownerId:'old-user'};
 c.__track.shift='old-shift';c.__track.owner='old-user';c.__track.background=true;c.__track.delayBattery=true;
 const pending=c.__task({data:{locations:[
  {timestamp:Date.now(),coords:{latitude:31,longitude:30,accuracy:10,speed:0,heading:0}},
  {timestamp:Date.now()+1,coords:{latitude:31,longitude:30,accuracy:10,speed:0,heading:0}},
 ]},error:null});
 while(!c.__track.releaseBattery) await new Promise(r=>setImmediate(r));
 c.__track.activeSession=false;c.__track.releaseBattery();await pending;
 assert.equal(c.__track.points.length,0);
 assert.equal(c.__track.lockedOwner,'old-user');
 assert.equal(c.__track.background,false);
});


test('a failed binding write cannot start tracking; a failed stop write still stops the OS service',async()=>{
 const c=await load('tracking'), tracking=c.module.exports;
 c.__track.failBinding=true;
 await assert.rejects(tracking.startTracking('shift',{background:true,ownerId:'owner'}),/تعذر تأكيد إيقاف/);
 assert.equal(c.__track.watcher,false);assert.equal(c.__track.background,false);
 c.__track.failBinding=false;
 const start=tracking.startTracking('shift',{background:true,ownerId:'owner'});
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 c.__track.release();await start;
 c.__track.failBinding=true;await assert.rejects(tracking.stopTracking(),/تعذر تأكيد إيقاف/);
 assert.equal(c.__track.watcher,false);assert.equal(c.__track.background,false);
});


test('watcher startup failure disables the published binding and prior background service',async()=>{
 const c=await load('tracking'), tracking=c.module.exports;
 c.__track.background=true; c.__track.failWatch=true;
 await assert.rejects(tracking.startTracking('shift',{background:true,ownerId:'owner'}));
 assert.equal(c.__track.binding,null);
 assert.equal(c.__track.shift,null);
 assert.equal(c.__track.background,false);
});

test('OS refusal to stop background tracking is reported, not claimed successful',async()=>{
 const c=await load('tracking'), tracking=c.module.exports;
 const start=tracking.startTracking('shift',{background:true,ownerId:'owner'});
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 c.__track.release(); await start;
 c.__track.failStop=true;
 await assert.rejects(tracking.stopTracking());
 assert.equal(c.__track.watcher,false); assert.equal(c.__track.binding,null);
 assert.equal(c.__track.background,true);
});


test('removal failure still stops background service and can be retried',async()=>{
 const c=await load('tracking'), tracking=c.module.exports;
 const start=tracking.startTracking('shift',{background:true,ownerId:'owner'});
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 c.__track.release(); await start; c.__track.failRemove=true;
 await assert.rejects(tracking.stopTracking());
 assert.equal(c.__track.background,false); assert.equal(c.__track.watcher,true);
 c.__track.failRemove=false; await tracking.stopTracking(); assert.equal(c.__track.watcher,false);
});

test('unknown OS state still attempts to stop and reports uncertainty',async()=>{
 const c=await load('tracking'), tracking=c.module.exports;
 const start=tracking.startTracking('shift',{background:true,ownerId:'owner'});
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 c.__track.release(); await start; c.__track.failStatus=true;
 await assert.rejects(tracking.stopTracking());
 assert.equal(c.__track.background,false); assert.equal(c.__track.watcher,false);
});

test('a failed replacement binding stops the old watcher and service rather than silently keeping them running',async()=>{
 const c=await load('tracking'), tracking=c.module.exports;
 const start=tracking.startTracking('old',{background:true,ownerId:'old-owner'});
 while(!c.__track.release) await new Promise(r=>setImmediate(r));
 c.__track.release(); await start; c.__track.failBinding=true;
 await assert.rejects(tracking.startTracking('new',{background:true,ownerId:'new-owner'}));
 assert.equal(c.__track.watcher,false); assert.equal(c.__track.background,false);
});
