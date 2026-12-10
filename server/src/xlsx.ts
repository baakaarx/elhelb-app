/**
 * Minimal XLSX writer — no external dependency.
 *
 * Why not CSV? Excel decides the delimiter and the text encoding from the machine locale,
 * so an Arabic Windows install opens a comma-separated UTF-8 file either as one column or as
 * mojibake. A real workbook (zipped SpreadsheetML) carries the encoding and the column layout
 * inside the file, so it opens correctly everywhere: Excel, LibreOffice, Google Sheets, Numbers.
 *
 * The writer covers what the registers need: a bold header row, right-to-left sheet direction,
 * column widths, frozen header, numbers as numbers and text as text.
 */
import { deflateRawSync } from 'node:zlib';

export type CellValue = string | number | null | undefined;

export interface SheetOptions {
  /** Worksheet name shown on the tab. */
  name?: string;
  /**
   * How many leading rows get the bold header style.
   *
   * This no longer freezes anything. Freezing existed to keep a header visible while scrolling a
   * single long table; the reports put several unrelated blocks on one sheet, so the frozen band
   * covered the first block and every number below it appeared under the wrong heading.
   */
  headerRows?: number;
  /** Column widths in Excel units, by column index. */
  widths?: number[];
}

/** One worksheet inside a multi-sheet workbook. */
export interface Sheet {
  name: string;
  rows: CellValue[][];
  headerRows?: number;
  widths?: number[];
}


const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = -1;
  for (let i = 0; i < buffer.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

/** A → 1, Z → 26, AA → 27 … */
export function columnName(index: number): string {
  let name = '';
  let n = index + 1;
  while (n > 0) {
    const rest = (n - 1) % 26;
    name = String.fromCharCode(65 + rest) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // XML 1.0 permits tabs/newlines and valid scalar values, but not lone surrogates,
    // U+FFFE/U+FFFF or the other prohibited control characters.
    .replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '');
}

function cellXml(ref: string, value: CellValue, style: number): string {
  const s = style ? ` s="${style}"` : '';
  if (value === null || value === undefined || value === '') return `<c r="${ref}"${s}/>`;
  if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}"${s}><v>${value}</v></c>`;
  // Numbers sent as text (amounts formatted by the caller) stay text so Excel keeps the grouping.
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escapeXml(String(value))}</t></is></c>`;
}

function sheetXml(rows: CellValue[][], options: SheetOptions): string {
  const headerRows = options.headerRows ?? 1;
  const widths = options.widths ?? [];
  const cols = widths.length
    ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';
  /*
   * Rows 1..headerRows are bold so a reader sees where the table starts. They are deliberately not
   * frozen: with several blocks stacked on one sheet the frozen band belongs to the first block and
   * follows the reader down into the second, where the same cells mean something else.
   */
  const body = rows.map((row, r) => {
    const cells = row
      .map((value, c) => cellXml(`${columnName(c)}${r + 1}`, value, r < headerRows ? 1 : 0))
      .join('');
    return `<row r="${r + 1}">${cells}</row>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView rightToLeft="1" workbookViewId="0" tabSelected="1"/></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="16"/>` +
    cols +
    `<sheetData>${body}</sheetData>` +
    `</worksheet>`;
}

function stylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
    `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`;
}

interface ZipEntry { name: string; data: Buffer }

const DOS_TIME = 0;
const DOS_DATE = 0x21; // 1980-01-01 — a fixed stamp keeps builds reproducible.

function zip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.data, { level: 6 });
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 file names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);

    locals.push(local, compressed);
    centrals.push(central);
    offset += local.length + compressed.length;
  }

  const centralSize = centrals.reduce((sum, buffer) => sum + buffer.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, end]);
}

/**
 * Builds a .xlsx workbook — one sheet, or several.
 *
 * Several sheets are the point: a sales report answers three different questions (what was sold, who
 * sold it, what was not attributed), and each one is its own table with its own headings. Stacked on a
 * single sheet they share one column layout, so «رقم المهندس» and «العميل» land in the same column
 * and the file reads as corrupted even though every value in it is right.
 */
export function buildXlsx(rowsOrSheets: CellValue[][] | Sheet[], options: SheetOptions = {}): Buffer {
  const sheets: Sheet[] = isSheetList(rowsOrSheets)
    ? rowsOrSheets
    : [{ name: options.name || 'Sheet1', rows: rowsOrSheets, headerRows: options.headerRows, widths: options.widths }];
  if (!sheets.length) sheets.push({ name: 'Sheet1', rows: [] });

  const files: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml(sheets), 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml(), 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml(sheets), 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRelsXml(sheets), 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml(), 'utf8') },
    ...sheets.map((sheet, i): ZipEntry => ({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: Buffer.from(sheetXml(sheet.rows, { headerRows: sheet.headerRows, widths: sheet.widths }), 'utf8'),
    })),
  ];
  return zip(files);
}

/** A caller passing sheet objects, rather than the bare rows of the single-sheet form. */
function isSheetList(value: CellValue[][] | Sheet[]): value is Sheet[] {
  const first = value[0] as unknown;
  return !!first && typeof first === 'object' && !Array.isArray(first) && 'rows' in (first as object);
}

/**
 * Excel refuses to open a workbook with two tabs of the same name, so a clash gets a suffix.
 *
 * The suffix is appended to a name that has already been cut to 31 characters, and cutting the
 * result again would delete the suffix itself: three sheets called with a full-length name all came
 * out identical, which is the corruption this function exists to prevent. The base is shortened
 * first so the number always survives, and the result is checked against the names already taken
 * rather than against a counter — two different long names can still collide after shortening.
 */
function sheetNames(sheets: Sheet[]): string[] {
  const taken = new Set<string>();
  return sheets.map((sheet, i) => {
    const cleaned = (sheet.name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').trim() || `Sheet${i + 1}`;
    if (!taken.has(cleaned.slice(0, 31))) {
      const name = cleaned.slice(0, 31);
      taken.add(name);
      return name;
    }
    for (let n = 2; n < 1000; n++) {
      const suffix = ` (${n})`;
      const candidate = `${cleaned.slice(0, 31 - suffix.length)}${suffix}`;
      if (!taken.has(candidate)) { taken.add(candidate); return candidate; }
    }
    // Unreachable with a real report; a name that cannot be made unique must not silently repeat.
    const fallback = `Sheet${i + 1}`.slice(0, 31);
    taken.add(fallback);
    return fallback;
  });
}

function contentTypesXml(sheets: Sheet[]): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `</Types>`;
}

function rootRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;
}

function workbookXml(sheets: Sheet[]): string {
  const names = sheetNames(sheets);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    names.map((name, i) => `<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
    `</sheets></workbook>`;
}

function workbookRelsXml(sheets: Sheet[]): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
    `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;
}

export const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
