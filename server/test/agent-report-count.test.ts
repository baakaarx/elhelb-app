import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import { reviewDailyReports } from '../src/agent/tasks/reviewDailyReports.js';

test('agent reports the full pending count when its reviewed sample is limited',()=>{
 const store=new Store(':memory:');
 try {
  const now=Date.now();
  store.run("INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES('rep','مهندس','rep@agent.test','x','rep',?)",now);
  for(let i=0;i<21;i++){
   const date=new Date(Date.UTC(2025,0,1+i)).toISOString().slice(0,10);
   store.run("INSERT INTO daily_reports(id,user_id,engineer_name,report_date,day_name,created_at,signed_name,signed_at) VALUES(?,?,?,?,?,?,?,?)",`r${i}`,'rep','مهندس',date,'يوم',now,'مهندس',now);
  }
  const result=reviewDailyReports(store,{limit:20});
  assert.equal(result.details.items.length,20);
  assert.equal(result.details.totalPending,21);
  assert.match(result.summary,/21/);
 } finally { store.close(); }
});
