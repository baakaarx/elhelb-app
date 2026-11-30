import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/db.js';
import { pruneBackups } from '../../scripts/backup-retention.mjs';

const schedule=fileURLToPath(new URL('../../scripts/backup-scheduled.sh',import.meta.url));
const env=(db:string,root:string)=>({...process.env,DB_PATH:db,BACKUP_ROOT:root,BACKUP_TIMEZONE:'Africa/Cairo'});
const hasFlock=(()=>{try{execFileSync('bash',['-c','command -v flock'],{stdio:'ignore'});return true;}catch{return false;}})();

test('daily and monthly snapshots are separate, restorable, private and do not touch the live database',{
 skip:!hasFlock?'requires the Linux flock utility':false,
},()=>{
 const dir=mkdtempSync(join(tmpdir(),'elhelp-schedule-'));
 try{
  const path=join(dir,'company.db'),root=join(dir,'backups'),store=new Store(path),now=Date.now();
  store.run("INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES ('user','مدير','test@example.com','hash','admin',?)",now);
  store.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('customer','عميل تجربة',?,?)",now,now);
  store.run("INSERT INTO products(id,name,unit,unit_size,created_at,updated_at) VALUES ('product','صنف تجربة','عبوة','٥٠',?,?)",now,now);
  store.run("INSERT INTO warehouses(id,name,created_at) VALUES ('warehouse','مخزن تجربة',?)",now);
  store.run("INSERT INTO warehouse_stock(warehouse_id,product_id,milli_qty) VALUES ('warehouse','product',7000)");
  try {
   for(const mode of ['daily','monthly']){
    execFileSync('bash',[schedule,mode],{env:env(path,root),stdio:'pipe'});
    const archives=readdirSync(join(root,mode)).filter(x=>x.endsWith('.db.gz'));assert.equal(archives.length,1);
    const archive=join(root,mode,archives[0]);
    if(process.platform!=='win32')assert.equal(statSync(archive).mode & 0o777,0o600);
    const restored=join(dir,`${mode}-restore.db`);writeFileSync(restored,gunzipSync(readFileSync(archive)));
    const copy=new DatabaseSync(restored,{readOnly:true});try{
     assert.equal(copy.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');
     assert.equal(copy.prepare("SELECT name FROM customers WHERE id='customer'").get()?.name,'عميل تجربة');
     assert.equal(copy.prepare("SELECT name FROM products WHERE id='product'").get()?.name,'صنف تجربة');
     assert.equal(copy.prepare("SELECT milli_qty FROM warehouse_stock WHERE warehouse_id='warehouse'").get()?.milli_qty,7000);
    }finally{copy.close();}
   }
   assert.equal(store.get("SELECT milli_qty FROM warehouse_stock WHERE warehouse_id='warehouse'")?.milli_qty,7000);
  }finally{store.close();}
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('retention removes only expired valid archives and never follows symlinks or future timestamps',()=>{
 const dir=mkdtempSync(join(tmpdir(),'elhelp-retention-'));try{
  const daily=join(dir,'daily'),monthly=join(dir,'monthly');mkdirSync(daily);mkdirSync(monthly);
  const now=new Date(2026,10,15,12),day=86400000;
  const make=(folder:string,name:string,age:number)=>{const path=join(folder,name);writeFileSync(path,'test');const time=new Date(now.getTime()-age*day);utimesSync(path,time,time);};
  make(daily,'mandoub-2026-10-15_0230-old001.db.gz',31);make(daily,'mandoub-2026-10-16_0230-new001.db.gz',29);
  make(daily,'mandoub-2026-10-14_0230-future.db.gz',-1);make(daily,'mandoub-2026-13-01_0230-bad001.db.gz',40);
  make(daily,'personal-file.db.gz',90);
  let symlinkCreated=false;
  try { symlinkSync(join(dir,'missing'),join(daily,'mandoub-2026-01-01_0230-link01.db.gz')); symlinkCreated=true; }
  catch(error) {
   const code=(error as NodeJS.ErrnoException).code;
   if(process.platform!=='win32'||!['EPERM','EACCES','ENOTSUP'].includes(code??''))throw error;
  }
  assert.equal(pruneBackups(daily,'daily',now),1);assert.ok(readdirSync(daily).includes('mandoub-2026-10-16_0230-new001.db.gz'));
  assert.ok(readdirSync(daily).includes('personal-file.db.gz'));
  if(symlinkCreated)assert.ok(readdirSync(daily).includes('mandoub-2026-01-01_0230-link01.db.gz'));
  assert.ok(readdirSync(daily).includes('mandoub-2026-10-14_0230-future.db.gz'));assert.ok(readdirSync(daily).includes('mandoub-2026-13-01_0230-bad001.db.gz'));
  make(monthly,'mandoub-2025-11-01_0245-old001.db.gz',380);make(monthly,'mandoub-2025-12-01_0245-new001.db.gz',350);make(monthly,'mandoub-2026-11-01_0245-new002.db.gz',14);
  assert.equal(pruneBackups(monthly,'monthly',now),1);assert.equal(readdirSync(monthly).length,2);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('a failed new snapshot never prunes an older backup',()=>{
 const dir=mkdtempSync(join(tmpdir(),'elhelp-schedule-fail-'));try{
  const root=join(dir,'backups'),daily=join(root,'daily');mkdirSync(daily,{recursive:true});
  const old=join(daily,'mandoub-2020-01-01_0230-old001.db.gz');writeFileSync(old,'previous backup');utimesSync(old,new Date(2020,0,1),new Date(2020,0,1));
  assert.throws(()=>execFileSync('bash',[schedule,'daily'],{env:env(join(dir,'missing.db'),root),stdio:'pipe'}),error=>{
   const stderr=(error as NodeJS.ErrnoException & {stderr?:Buffer}).stderr?.toString()??'';
   assert.match(stderr,/backup_failed mode=daily status=1 at=\d{4}-\d{2}-\d{2}T/);
   return true;
  });
  assert.equal(readFileSync(old,'utf8'),'previous backup');
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('scheduled backup refuses a symlink directory',{
 skip:!hasFlock?'requires flock':false,
},t=>{
 const dir=mkdtempSync(join(tmpdir(),'elhelp-schedule-links-'));try{
  const root=join(dir,'backups');mkdirSync(root);const target=join(dir,'elsewhere');mkdirSync(target);
  try { symlinkSync(target,join(root,'daily')); }
  catch(error) {
   const code=(error as NodeJS.ErrnoException).code;
   if(process.platform==='win32'&&['EPERM','EACCES','ENOTSUP'].includes(code??'')){t.skip('symlink creation is not permitted');return;}
   throw error;
  }
  assert.throws(()=>execFileSync('bash',[schedule,'daily'],{env:env(join(dir,'missing.db'),root),stdio:'pipe'}));
  assert.deepEqual(readdirSync(target),[]);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('scheduled backup rejects an invalid mode before touching the lock utility',()=>{
 const dir=mkdtempSync(join(tmpdir(),'elhelp-schedule-invalid-'));try{
  assert.throws(()=>execFileSync('bash',[schedule,'yearly'],{env:env(join(dir,'missing.db'),join(dir,'backups')),stdio:'pipe'}));
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('scheduled backup reports the missing lock utility instead of claiming contention',{
 skip:hasFlock?'flock is available':false,
},()=>{
 const dir=mkdtempSync(join(tmpdir(),'elhelp-schedule-no-flock-'));try{
  assert.throws(
   ()=>execFileSync('bash',[schedule,'daily'],{env:env(join(dir,'missing.db'),join(dir,'backups')),stdio:'pipe'}),
   error=>{
    const stderr=(error as NodeJS.ErrnoException & {stderr?:Buffer}).stderr?.toString()??'';
    assert.match(stderr,/flock is required/);
    assert.doesNotMatch(stderr,/another backup is running/);
    return true;
   },
  );
 }finally{rmSync(dir,{recursive:true,force:true});}
});
