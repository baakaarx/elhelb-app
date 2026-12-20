/**
 * Repairs the copyable text layer of PDFs drawn by pdfkit, without touching the page.
 *
 * `docs/عيب-النص-العربي-في-PDF.md` records the measurements. In short, the drawn document is
 * correct and the text beneath it is not. pdfkit records, for each embedded glyph, the code points
 * that glyph stands for:
 *
 *     this.unicode[glyphId] = glyph.codePoints
 *
 * Arabic shaping substitutes ligatures, and `لا` is one glyph standing for two code points. The
 * ToUnicode CMap prints those two code points as one entry, and a reader concatenates them in
 * stored order, so the pair comes back reversed: `السلام` extracts as `السالم`.
 *
 * The repair reverses only those multi-code-point entries, at the moment the CMap is written.
 * `this.unicode` is read nowhere else in pdfkit, and each glyph id is assigned exactly once, so
 * these slots cannot affect widths, spacing or the drawing operators. The page is produced from
 * the same glyph ids either way, which `test/pdf-text.test.ts` asserts by comparing the content
 * stream of a repaired and an unrepaired file.
 *
 * The override is installed on the font prototype once, but it acts only on documents that asked
 * for it: an embedded font carries a reference to its document, and the repair fires only when
 * that document is in the set below. An earlier version applied it to every font in the process,
 * which made the behaviour of one PDF depend on whether another had been rendered first.
 *
 * Known limitation: word order. Arabic runs right to left and pdfkit lays each run out in visual
 * order, so a reader that concatenates glyphs sees the rightmost word first and `مزرعة السلام`
 * becomes `السلاممزرعة`. A CMap maps one glyph to code points and cannot reorder words, so that
 * belongs to the drawing layer and is recorded in the document above rather than patched here.
 */

interface UnicodeCapableFont {
  unicode: number[][];
  toUnicodeCmap: () => unknown;
  document?: object;
}

interface Patchable {
  toUnicodeCmap: () => unknown;
  __elhelpPatched?: boolean;
}

/** Documents whose text map should be corrected. */
const wanted = new WeakSet<object>();

/**
 * Reverse the code points of every multi-code-point CMap entry, in place.
 *
 * Exposed because it is the whole of the repair and it is pure, so it can be tested directly.
 * Returns how many entries were reversed.
 */
export function reverseLigatureEntries(unicode: number[][]): number {
  let reversed = 0;
  for (let index = 0; index < unicode.length; index += 1) {
    const codePoints = unicode[index];
    if (!Array.isArray(codePoints) || codePoints.length < 2) continue;
    // The pair is stored in visual order; a reader joins them left to right, so they must sit in
    // logical order instead.
    unicode[index] = [...codePoints].reverse();
    reversed += 1;
  }
  return reversed;
}

/**
 * Ask for the repair on one document.
 *
 * Call after `registerFont` and before the first `text` call. Returns false when the document has
 * no embedded font yet, in which case nothing is changed and the PDF is written as it always was.
 */
export function repairPdfkitText(document: object): boolean {
  const font = (document as { _font?: UnicodeCapableFont })._font;
  if (!font) return false;
  const prototype = Object.getPrototypeOf(font) as Patchable | null;
  if (!prototype || typeof prototype.toUnicodeCmap !== 'function') return false;

  wanted.add(document);
  if (!prototype.__elhelpPatched) {
    const original = prototype.toUnicodeCmap;
    prototype.toUnicodeCmap = function patched(this: UnicodeCapableFont) {
      // Only documents that asked for it, and only the text map: the glyphs are already drawn.
      if (this.document && wanted.has(this.document) && Array.isArray(this.unicode)) {
        reverseLigatureEntries(this.unicode);
      }
      return original.call(this);
    };
    prototype.__elhelpPatched = true;
  }
  return true;
}
