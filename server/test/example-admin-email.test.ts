import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {readConfig} from '../src/config.js';

test('warns for both documented and legacy sample manager emails, but not real addresses',()=>{
 const original={email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD,mode:process.env.NODE_ENV};
 const warn=console.warn,messages:string[]=[];
 try{
  console.warn=(...args:unknown[])=>{messages.push(args.map(String).join(' '));};
  process.env.NODE_ENV='production';process.env.ADMIN_PASSWORD='LongEnoughPassword123!';
  const example=readFileSync(new URL('../../.env.example',import.meta.url),'utf8').match(/^ADMIN_EMAIL=(.+)$/m)?.[1];
  assert.equal(example,'manager@your-company.com');
  for(const email of [example,' ADMIN@YOUR-COMPANY.COM ']){
   messages.length=0;process.env.ADMIN_EMAIL=email;const config=readConfig();
   assert.equal(config.adminEmail,email.trim().toLowerCase());assert.equal(messages.length,1);assert.match(messages[0],/ADMIN_EMAIL.*template value/);assert.ok(messages[0].includes(config.adminEmail));assert.ok(!messages[0].includes(process.env.ADMIN_PASSWORD!));
  }
  messages.length=0;process.env.ADMIN_EMAIL='manager@actual-company.test';assert.equal(readConfig().adminEmail,'manager@actual-company.test');assert.deepEqual(messages,[]);
 }finally{
  console.warn=warn;
  for(const [key,value] of Object.entries({ADMIN_EMAIL:original.email,ADMIN_PASSWORD:original.password,NODE_ENV:original.mode})) {if(value===undefined)delete process.env[key];else process.env[key]=value;}
 }
});
