import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

const dockerfile=readFileSync(new URL('../Dockerfile',import.meta.url),'utf8');
const cmd=dockerfile.match(/^\s*CMD (node -e .*)$/m)?.[1];assert.ok(cmd,'Docker healthcheck command missing');
async function runHealth(port:number){
 const child=spawn('/bin/sh',['-c',cmd!],{env:{...process.env,PORT:String(port)},stdio:'ignore'});
 const [code]=await once(child,'exit');return code;
}
test('actual Docker health command follows configured port and rejects unhealthy responses',async()=>{
 let mode:'healthy'|'status'|'body'='healthy',seen:string[]=[];
 const server=createServer((req,res)=>{seen.push(req.url??'');res.setHeader('content-type','application/json');if(mode==='status')res.writeHead(503);res.end(mode==='body'?'bad-json':JSON.stringify({ok:true}));});
 server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert.ok(address&&typeof address!=='string');
 try{
  assert.equal(await runHealth(address.port),0);assert.deepEqual(seen,['/api/health']);
  mode='status';assert.notEqual(await runHealth(address.port),0);
  mode='body';assert.notEqual(await runHealth(address.port),0);
 }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
 assert.notEqual(await runHealth(address.port),0,'unreachable server is unhealthy');
});
