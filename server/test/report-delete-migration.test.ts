import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Store } from '../src/db.js';

test('report delete index upgrades retained legacy history without failing on malformed audit JSON',()=>{
 const dir=mkdtempSync(join(tmpdir(),'elhelp-report-test-')),path=join(dir,'isolated.sqlite');
 try{
  let store=new Store(path);
  store.run('DROP INDEX audit_deleted_report_id');
  store.run("INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES ('legacy','report.delete',?,?)",Date.now(),'{bad json');
  store.run("INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES ('legacy','daily_report.delete',?,?)",1,JSON.stringify({reportId:'old-id'}));
  const quickId=randomUUID();
  store.run("INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES ('legacy','report.delete',?,?)",1,JSON.stringify({reportId:quickId}));
  store.run("INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES ('legacy','report.delete',?,?)",1,JSON.stringify({reportId:{unexpected:'object'}}));
  store.close();store=new Store(path);
  try{
   const sql="SELECT 1 FROM audit_log WHERE action IN ('report.delete','daily_report.delete') AND action=? AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.reportId') END=? LIMIT 1";
   assert.ok(store.get(sql,'daily_report.delete','old-id'));
   assert.equal(store.get(sql,'report.delete','old-id'),undefined);
   const plan=store.all(`EXPLAIN QUERY PLAN ${sql}`,'daily_report.delete','old-id');
   assert.ok(plan.some(row=>String(row.detail).includes('audit_deleted_report_id')),JSON.stringify(plan));
   const digest=(id:string)=>createHash('sha256').update(id).digest('hex');
   assert.ok(store.get('SELECT 1 FROM report_deletion_guards WHERE action=? AND id_digest=?','daily_report.delete',digest('old-id')));
   assert.ok(store.get('SELECT 1 FROM report_deletion_guards WHERE action=? AND id_digest=?','report.delete',digest(quickId)));
   assert.equal(store.get('SELECT COUNT(*) AS n FROM report_deletion_guards')?.n,2);
   store.cleanup(365);
   assert.ok(store.get(sql,'daily_report.delete','old-id'),'cleanup retains audit');
   // Simulate a historical deletion by an older server; guards remain independent.
   store.run("DELETE FROM audit_log WHERE action='daily_report.delete' AND json_valid(metadata) AND json_extract(metadata,'$.reportId')=?",'old-id');
   assert.equal(store.get(sql,'daily_report.delete','old-id'),undefined);
   assert.ok(store.get('SELECT 1 FROM report_deletion_guards WHERE action=? AND id_digest=?','daily_report.delete',digest('old-id')));
  }finally{store.close();}
  store=new Store(path);
  try{assert.equal(store.get('SELECT COUNT(*) AS n FROM report_deletion_guards')?.n,2);}finally{store.close();}
 }finally{rmSync(dir,{recursive:true,force:true});}
});
