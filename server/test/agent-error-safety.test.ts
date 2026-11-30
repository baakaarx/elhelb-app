import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import {createApp} from '../src/app.js';
import {createAgentRouter} from '../src/agent/router.js';

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'agent-errors@test.local',adminPassword:'Password12345!'});
const {router,agent}=createAgentRouter(instance.store,instance.config);
const app=express();app.use(express.json());app.use((_req,res,next)=>{res.locals.user={id:'admin',role:'admin'};next();});app.use('/agent',router);
const client=request(app);test.after(async()=>instance.close());

test('unexpected agent error is logged on server, not exposed to the client',async()=>{
 const original=agent.run,previous=console.error,logs:unknown[][]=[];
 try{
  agent.run=async()=>{throw new Error('synthetic-secret-/internal/sqlite-path');};console.error=(...args:unknown[])=>{logs.push(args);};
  const result=await client.post('/agent/run').send({task:'field-alerts'});
  assert.equal(result.status,500);assert.deepEqual(result.body,{error:'تعذر تنفيذ المهمة. حاول مرة أخرى.'});
  assert.ok(!JSON.stringify(result.body).includes('synthetic-secret'));assert.ok(logs.some(args=>args.some(a=>String(a).includes('synthetic-secret'))));
 }finally{agent.run=original;console.error=previous;}
});

test('invalid user requests retain safe, actionable feedback',async()=>{
 const noRep=await client.post('/agent/run').send({task:'analyze-route'});assert.equal(noRep.status,400);assert.match(noRep.body.error,/repId مطلوب/);
 for(const task of ['summarize-day','analyze-route']){
  const missing=await client.post('/agent/run').send({task,repId:'missing-legacy-id',date:'2026-10-30'});assert.equal(missing.status,400);assert.equal(missing.body.error,'المهندس غير موجود');
  const invalidDate=await client.post('/agent/run').send({task,repId:'missing-legacy-id',date:'2026-02-30'});assert.equal(invalidDate.status,400);assert.match(invalidDate.body.error,/التاريخ/);
 }
 const malformed=await client.post('/agent/run').send({task:'field-alerts',limit:-1});assert.equal(malformed.status,400);
});
