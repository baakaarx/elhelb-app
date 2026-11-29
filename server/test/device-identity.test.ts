import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const mocks: Record<string, string> = {
  'react-native': 'export const Platform = { OS: globalThis.__os };',
  'expo-secure-store': 'export const getItemAsync = (...a) => globalThis.__store.get(...a); export const setItemAsync = (...a) => globalThis.__store.set(...a);',
  'expo-crypto': 'export const randomUUID = () => globalThis.__uuid();',
  'expo-constants': 'export default {deviceName:"test"};',
};
const bundle = await build({ entryPoints:[fileURLToPath(new URL('../../mobile/src/device.ts',import.meta.url))], bundle:true,platform:'node',format:'cjs',write:false,plugins:[{name:'mocks',setup(b){b.onResolve({filter:/.*/},a=>mocks[a.path]?{path:a.path,namespace:'mock'}:null);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:'js'}));}}] });
function load(env: Record<string, unknown>) {
  const c: any = { module: {exports:{}}, exports:{}, ...env };
  c.globalThis = c; vm.runInNewContext(bundle.outputFiles[0].text,c);
  return c.module.exports as {getDeviceId(): Promise<string>};
}

test('old device id is retained even without crypto or web locks', async () => {
  const values = new Map([['mandoub_device_id','android-old-device']]);
  const storage = { getItem: (k:string) => values.get(k) ?? null, setItem: () => { throw Error('must not write'); } };
  const id = load({__os:'web', localStorage:storage, navigator:{}});
  assert.equal(await id.getDeviceId(), 'android-old-device');
});

test('failed read, invalid stored id, failed write, or missing locks never produces a new id', async () => {
  const storage = { getItem: (_k:string): string | null => null, setItem: (_k:string, _v:string) => { throw Error('quota'); } };
  const locks = {request: async (_name:string, _options:unknown, fn:() => string) => fn()};
  const app = load({__os:'web', localStorage:storage, navigator:{locks}, crypto:webcrypto});
  await assert.rejects(app.getDeviceId(), /لم نرسل العملية/);
  const noLocks = load({__os:'web', localStorage:storage, navigator:{}, crypto:webcrypto});
  await assert.rejects(noLocks.getDeviceId(), /لم نرسل العملية/);
  const invalid = load({__os:'web', localStorage:{...storage, getItem:()=>' '}, navigator:{locks}, crypto:webcrypto});
  await assert.rejects(invalid.getDeviceId(), /لم نرسل العملية/);
  const noRead = load({__os:'web', localStorage:{...storage, getItem:()=>{throw Error('read')}} , navigator:{locks}, crypto:webcrypto});
  await assert.rejects(noRead.getDeviceId(), /لم نرسل العملية/);
});

test('independent browser tabs create and use the same cryptographic id', async () => {
  const values = new Map<string,string>(); let writes = 0;
  const storage = {getItem:(k:string)=>values.get(k) ?? null, setItem:(k:string,v:string)=>{writes++; values.set(k,v);}};
  let tail: Promise<unknown> = Promise.resolve();
  const locks = {request: (_name:string,_options:unknown,fn:()=>string) => {const next=tail.then(fn); tail=next.catch(()=>{}); return next;}};
  const a = load({__os:'web',localStorage:storage,navigator:{locks},crypto:webcrypto});
  const b = load({__os:'web',localStorage:storage,navigator:{locks},crypto:webcrypto});
  const [one,two] = await Promise.all([a.getDeviceId(),b.getDeviceId()]);
  assert.match(one,/^web-[0-9a-f-]{36}$/); assert.equal(one,two); assert.equal(writes,1);
});

test('native concurrent calls share initialization and failures allow a later retry', async () => {
  let value: string | null = null, writes = 0, fail = true;
  const store = { get:async()=>value, set:async (_key:string,id:string)=>{writes++; if(fail) throw Error('storage'); value=id;} };
  const app = load({__os:'android', __store:store, __uuid:()=> '12345678-1234-4234-8234-123456789abc'});
  await assert.rejects(app.getDeviceId(), /لم نرسل العملية/);
  assert.equal(value,null); fail = false;
  const [one,two] = await Promise.all([app.getDeviceId(),app.getDeviceId()]);
  assert.equal(one,two); assert.equal(writes,2); assert.equal(value,one);
  assert.equal(await app.getDeviceId(),one);
});

test('native failed verification does not claim an unsaved identity', async () => {
  const app = load({__os:'ios', __store:{get:async()=>null,set:async()=>{}}, __uuid:()=> 'uuid'});
  await assert.rejects(app.getDeviceId(), /لم نرسل العملية/);
});
