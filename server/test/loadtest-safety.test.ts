import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {createLoadtestPassword,validateLoadtestTarget} from '../../scripts/lib/loadtest-target.mjs';

const script=fileURLToPath(new URL('../../scripts/loadtest-fixed.mjs',import.meta.url));
test('generated account passwords are distinct and strong',()=>{
 const passwords=Array.from({length:100},()=>createLoadtestPassword());assert.equal(new Set(passwords).size,100);assert.ok(passwords.every(p=>p.length>=24&&!p.includes('LoadTest')));
});
test('target guard permits explicit loopback and requires separate consent for remote servers',()=>{
 for(const url of ['http://localhost:3001','http://127.0.0.1:3001','http://[::1]:3001'])assert.equal(validateLoadtestTarget(url,false).remote,false,url);
 for(const url of ['https://prod.example.test','http://127.0.0.1.evil.test:3001','http://192.168.1.4:3001']){
  assert.throws(()=>validateLoadtestTarget(url,false),/ALLOW_REMOTE_WRITE_TEST/);
  assert.equal(validateLoadtestTarget(url,true).remote,true);
 }
 for(const url of ['file:///tmp/test','http://u:p@localhost:3001','http://localhost:3001/?x=1','http://localhost:3001/#test','not-a-url'])assert.throws(()=>validateLoadtestTarget(url,true));
});
test('load tester refuses a remote target before any network or destructive operations',()=>{
 const env={...process.env,BASE_URL:'https://do-not-contact.invalid',ADMIN_EMAIL:'test@example.test',ADMIN_PASSWORD:'test-password',ALLOW_WRITE_TEST:'yes',ALLOW_REMOTE_WRITE_TEST:''};
 const result=spawnSync(process.execPath,[script],{env,encoding:'utf8',timeout:10000});
 assert.notEqual(result.status,0);assert.match(result.stderr,/ALLOW_REMOTE_WRITE_TEST/);assert.doesNotMatch(result.stdout,/setup|login/i);
});
test('load tester does not follow a redirect with test credentials',async()=>{
 let loginRequests=0,redirectRequests=0;
 const server=createServer((req,res)=>{if(req.url==='/api/auth/login'){loginRequests++;res.writeHead(302,{Location:'/redirected'});res.end();}else{redirectRequests++;res.writeHead(200);res.end('{}');}});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const addr=server.address();assert.ok(addr&&typeof addr!=='string');
  const env={...process.env,BASE_URL:`http://127.0.0.1:${addr.port}`,ADMIN_EMAIL:'test@example.test',ADMIN_PASSWORD:'test-password',ALLOW_WRITE_TEST:'yes',LOGIN_DELAY_MS:'0'};
  const child=spawn(process.execPath,[script],{env,stdio:'ignore'});
  const [code]=await once(child,'exit');assert.notEqual(code,0);assert.equal(loginRequests,1);assert.equal(redirectRequests,0);
 }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
});
