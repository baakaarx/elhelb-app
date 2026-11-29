import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';

test('report delete index upgrades retained legacy history without failing on malformed audit JSON',()=>{
 const dir=mkdtempSync(join(tmpdir(),'elhelp-report-test-')),path=join(dir,'isolated.sqlite');
 try{
  let store=new Store(path);
  store.run('DROP INDEX audit_deleted_report_id');
  store.run("INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES ('legacy','report.delete',?,?)",Date.now(),'{bad json');
  store.run("INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES ('legacy','daily_report.delete',?,?)",Date.now(),JSON.stringify({reportId:'old-id'}));
  store.close();store=new Store(path);
  try{
   const sql="SELECT 1 FROM audit_log WHERE action IN ('report.delete','daily_report.delete') AND action=? AND CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.reportId') END=? LIMIT 1";
   assert.ok(store.get(sql,'daily_report.delete','old-id'));
   assert.equal(store.get(sql,'report.delete','old-id'),undefined);
   const plan=store.all(`EXPLAIN QUERY PLAN ${sql}`,'daily_report.delete','old-id');
   assert.ok(plan.some(row=>String(row.detail).includes('audit_deleted_report_id')),JSON.stringify(plan));
  }finally{store.close();}
 }finally{rmSync(dir,{recursive:true,force:true});}
});
