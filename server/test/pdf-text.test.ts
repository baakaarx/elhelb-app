import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { repairPdfkitText, reverseLigatureEntries } from '../src/pdfText.js';

const require = createRequire(import.meta.url);
const PDFDocument = require('@foliojs-fork/pdfkit');
const cairo = join(dirname(require.resolve('@expo-google-fonts/cairo/package.json')), '400Regular/Cairo_400Regular.ttf');

async function render(text: string, repair: boolean): Promise<Buffer> {
  const document = new PDFDocument({ size: 'A4', margin: 40 });
  const chunks: Buffer[] = [];
  document.on('data', (chunk: Buffer) => chunks.push(chunk));
  const finished = new Promise<Buffer>((resolve) => document.on('end', () => resolve(Buffer.concat(chunks))));
  document.registerFont('f', cairo);
  document.font('f').fontSize(14);
  if (repair) repairPdfkitText(document);
  document.text(text);
  document.end();
  return finished;
}

async function extract(bytes: Buffer): Promise<string> {
  const document = await getDocument({ data: new Uint8Array(bytes) }).promise;
  let text = '';
  for (let page = 1; page <= document.numPages; page += 1) {
    const content = await (await document.getPage(page)).getTextContent();
    text += (content.items as { str?: string }[]).map((item) => item.str ?? '').join('');
  }
  return text;
}

// Single words: the unit the CMap can be held responsible for. Word order is a property of the
// drawing layer (Arabic is laid out right to left, so the rightmost word is written first) and is
// recorded as a known limitation in src/pdfText.ts rather than asserted here.
const words = ['مزرعة', 'السلام', 'لا', 'الإسكندرية', 'الاثنين', 'تقرير'];

test('a single Arabic word survives copying out of the generated PDF', async () => {
  for (const word of words) {
    const extracted = await extract(await render(word, true));
    assert.equal(extracted, word, `«${word}» must read back unchanged, got «${extracted}»`);
  }
});

test('without the repair, the ligature is handed back reversed', async () => {
  // The regression guard. If a future pdfkit or font corrects the pair itself, this fails and the
  // repair should be deleted rather than kept as decoration.
  const extracted = await extract(await render('السلام', false));
  assert.equal(extracted, 'السالم', 'pdfkit now handles the ligature; remove the repair');
});

test('one document being repaired does not change another', async () => {
  // The override lives on the shared font prototype, so it must be scoped to the document that
  // asked for it. Without that scoping, this test reads `السلام` where it expects `السالم`.
  const repaired = await render('السلام', true);
  const plain = await render('السلام', false);
  assert.equal(await extract(repaired), 'السلام');
  assert.equal(await extract(plain), 'السالم');
});

test('the repair changes the text map and not the drawing', async () => {
  // Same glyph ids in the same positions: only the ToUnicode stream differs between the files.
  const plain = await render('مزرعة السلام', false);
  const repaired = await render('مزرعة السلام', true);
  // The content stream is deflated, so it has to be decoded before the drawing operators can be
  // read. This returns the text-drawing operations, which must be byte-for-byte identical.
  const drawing = (bytes: Buffer) => {
    const found: string[] = [];
    let cursor = 0;
    while ((cursor = bytes.indexOf('stream', cursor)) >= 0) {
      let at = cursor + 6;
      if (bytes[at] === 13) at += 1;
      if (bytes[at] === 10) at += 1;
      const end = bytes.indexOf('endstream', at);
      if (end < 0) break;
      try {
        const decoded = inflateSync(bytes.subarray(at, end)).toString('latin1');
        if (decoded.includes('TJ')) found.push(decoded);
      } catch {
        // A font file is a stream too; it is not the drawing and does not decode as text.
      }
      cursor = end + 9;
    }
    return found.join('|');
  };
  assert.ok(drawing(plain).includes('TJ'));
  assert.equal(drawing(plain), drawing(repaired));
});

test('ligature entries are reversed and single ones are left alone', () => {
  const unicode = [[0], [32], [1605], [1604, 1575], [1587]];
  assert.equal(reverseLigatureEntries(unicode), 1);
  assert.deepEqual(unicode[3], [1575, 1604]);
  assert.deepEqual(unicode[2], [1605]);
});

test('a document with no embedded font is left unusable-free', async () => {
  const document = new PDFDocument({ size: 'A4' });
  assert.equal(repairPdfkitText(document), false);
  document.end();
});
