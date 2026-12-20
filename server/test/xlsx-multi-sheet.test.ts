/**
 * The sales workbook's shape, checked against the workbook a reader actually opens.
 *
 * The defect these cover: five unrelated blocks were stacked on one sheet with a single frozen
 * header row. The frozen band belonged to the first block, so from row 2 down every value sat under
 * a heading from a different table — «رقم المهندس» over «العميل» — and the file read as though the
 * numbers were wrong. The values were always right; the layout was not.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { buildXlsx, type CellValue, type Sheet } from '../src/xlsx.js';

/** Reads the workbook's zip directory without a dependency, the way Excel does. */
function unzip(buffer: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  let offset = 0;
  while (offset < buffer.length - 4 && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const size = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString();
    const start = offset + 30 + nameLength + extraLength;
    const raw = buffer.subarray(start, start + size);
    files.set(name, (method === 8 ? inflateRawSync(raw) : raw).toString());
    offset = start + size;
  }
  return files;
}

/** Every `<c>` reference in a sheet, so a cell can be asserted at the address Excel shows. */
function cells(xml: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of xml.matchAll(/<c r="([A-Z]+\d+)"[^>]*>(?:<v>([^<]*)<\/v>|<is><t[^>]*>([^<]*)<\/t><\/is>)?/g)) {
    found.set(match[1], match[2] ?? match[3] ?? '');
  }
  return found;
}

const sheets: Sheet[] = [
  { name: 'الملخص', rows: [['تقرير المبيعات المؤكدة'], [], ['الفترة', '2025'], ['إجمالي صافي المبيعات (ج.م)', 520]], headerRows: 0, widths: [46, 30] },
  { name: 'المهندسون', rows: [['المهندس', 'عدد الفواتير', 'قيمة البيع (ج.م)', 'رقم المهندس'], ['مهندس BETA (مفصول)', 1, 300, 'id1']], headerRows: 1, widths: [36, 16, 20, 38] },
  { name: 'الأصناف', rows: [['الشهر', 'العميل', 'رقم العميل', 'الصنف', 'الوحدة', 'حجم العبوة', 'الكمية', 'القيمة (ج.م)', 'رقم الصنف'], ['2025-01', 'عميل FARM-A', 'c1', 'سماد PACK-A', 'شيكارة', '50 كجم', 1.5, 150, 'p1']], headerRows: 1, widths: [12, 28, 38, 26, 12, 14, 12, 18, 38] },
];

test('each table gets its own sheet, and every sheet is declared everywhere Excel looks', () => {
  const files = unzip(buildXlsx(sheets));

  const workbook = files.get('xl/workbook.xml')!;
  const names = [...workbook.matchAll(/<sheet name="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(names, ['الملخص', 'المهندسون', 'الأصناف']);

  // A sheet listed in workbook.xml but missing its part, its content-type override or its
  // relationship is not an error Excel recovers from: it reports a corrupt file.
  const contentTypes = files.get('[Content_Types].xml')!;
  const rels = files.get('xl/_rels/workbook.xml.rels')!;
  for (let i = 1; i <= sheets.length; i++) {
    assert.ok(files.has(`xl/worksheets/sheet${i}.xml`), `sheet${i}.xml missing`);
    assert.match(contentTypes, new RegExp(`PartName="/xl/worksheets/sheet${i}\\.xml"`), `sheet${i} has no content type`);
    assert.match(rels, new RegExp(`Id="rId${i}"[^>]*Target="worksheets/sheet${i}\\.xml"`), `sheet${i} has no relationship`);
  }
  // Styles must stay addressable by the id the sheets write into their `s="…"` attributes.
  assert.match(rels, new RegExp(`Id="rId${sheets.length + 1}"[^>]*Target="styles.xml"`));
});

test('no sheet freezes a header row, because a second block would inherit the first one', () => {
  const files = unzip(buildXlsx(sheets));
  for (let i = 1; i <= sheets.length; i++) {
    const xml = files.get(`xl/worksheets/sheet${i}.xml`)!;
    assert.doesNotMatch(xml, /<pane/, `sheet${i} still freezes a band`);
    assert.match(xml, /rightToLeft="1"/, `sheet${i} lost its right-to-left direction`);
  }
});

test('values land in the column their own heading names', () => {
  const files = unzip(buildXlsx(sheets));
  const items = cells(files.get('xl/worksheets/sheet3.xml')!);

  // The row that used to sit under «رقم المهندس» now sits under «العميل».
  assert.equal(items.get('A2'), '2025-01');
  assert.equal(items.get('B2'), 'عميل FARM-A');
  assert.equal(items.get('D2'), 'سماد PACK-A');
  assert.equal(items.get('G2'), '1.5');
  assert.equal(items.get('H2'), '150');

  const reps = cells(files.get('xl/worksheets/sheet2.xml')!);
  assert.equal(reps.get('A2'), 'مهندس BETA (مفصول)');
  assert.equal(reps.get('C2'), '300');
  assert.equal(reps.get('D2'), 'id1');
});

test('the single-sheet form still works, so callers that have one table are unaffected', () => {
  const files = unzip(buildXlsx([['الصنف', 'الكمية'], ['برنس', 10]], { name: 'المخزون' }));
  assert.match(files.get('xl/workbook.xml')!, /<sheet name="المخزون"/);
  assert.equal(cells(files.get('xl/worksheets/sheet1.xml')!).get('B2'), '10');
});

test('two sheets asking for one name get distinct tabs instead of a rejected workbook', () => {
  const tabNames = (sheets: Array<{ name: string }>) => {
    const files = unzip(buildXlsx(sheets.map(s => ({ ...s, rows: [['x']] }))));
    return [...files.get('xl/workbook.xml')!.matchAll(/<sheet name="([^"]+)"/g)].map(m => m[1]);
  };
  for (const same of ['الأصناف', 'ا'.repeat(31)]) {
    const names = tabNames([{ name: same }, { name: same }, { name: same }]);
    assert.equal(new Set(names).size, names.length, `duplicate tab names for «${same}»: ${JSON.stringify(names)}`);
    assert.ok(names.every(n => n.length <= 31), `a tab name exceeded Excel's limit: ${JSON.stringify(names)}`);
  }
});

test('the numeric column is still a number, so a total in Excel adds up', () => {
  const rows: CellValue[][] = [['قيمة', 150.5]];
  const files = unzip(buildXlsx([{ name: 'x', rows }]));
  // `<v>` without `t="inlineStr"` is what makes Excel treat it as arithmetic rather than text.
  assert.match(files.get('xl/worksheets/sheet1.xml')!, /<c r="B1"[^>]*><v>150\.5<\/v><\/c>/);
});

test('an empty workbook is still a workbook', () => {
  const files = unzip(buildXlsx([]));
  assert.ok(files.has('xl/workbook.xml'));
  assert.ok(files.has('xl/worksheets/sheet1.xml'));
});
