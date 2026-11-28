import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { buildXlsx } from '../src/xlsx.js';

function sheet(buffer:Buffer):string {
 let offset=0;
 while (buffer.readUInt32LE(offset)===0x04034b50) {
  const method=buffer.readUInt16LE(offset+8), size=buffer.readUInt32LE(offset+18);
  const nameLength=buffer.readUInt16LE(offset+26), extraLength=buffer.readUInt16LE(offset+28);
  const name=buffer.subarray(offset+30,offset+30+nameLength).toString();
  const start=offset+30+nameLength+extraLength;
  if(name==='xl/worksheets/sheet1.xml')return (method===8?inflateRawSync(buffer.subarray(start,start+size)):buffer.subarray(start,start+size)).toString('utf8');
  offset=start+size;
 }
 throw new Error('missing worksheet');
}

test('XLSX removes illegal XML characters but preserves valid Arabic, emoji, newlines and text escaping',()=>{
 const text=sheet(buildXlsx([['اسم'],['أحمد\ufffe\uffff\u0001\ud800 سالم 😀\n & < =1']]));
 assert.ok(!/[\ufffe\uffff\u0001\ud800]/u.test(text));
 assert.match(text,/أحمد سالم 😀\n &amp; &lt; =1/);
 assert.match(text,/t="inlineStr"/);
});
