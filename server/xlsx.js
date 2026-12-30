/**
 * 零依赖表格读写：XLSX（读取 + 生成）与 CSV（读取）。
 * - 不用 SheetJS / 外网 CDN：解析用 node:zlib 解压 ZIP + 正则读 OOXML（sharedStrings / 第一张工作表 / 富文本 / 跳过空行）
 * - 生成 XLSX：最小 OOXML（inlineStr、可给指定行整行填淡黄底色、按内容估列宽），deflate 压缩写入 ZIP
 * - 不支持旧版二进制 .xls（请另存为 .xlsx 或 .csv）
 */
import zlib from 'node:zlib';
import { crc32 } from './zip.js';

const MAX_ROWS = 20000;
const MAX_COLS = 200;

/* ===================== 通用 ===================== */

function decodeXml(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeXml(s) {
  return String(s == null ? '' : s)
    // XML 1.0 不允许的控制字符直接去掉
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ===================== ZIP 读取 ===================== */

function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('文件不是有效的表格文件');
  let eocd = -1;
  const from = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= from; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('文件不是有效的 XLSX（无法找到 ZIP 目录）');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || count === 0xffff) throw new Error('表格过大（ZIP64），请拆分后再试');
  const files = new Map();
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    try {
      if (method === 0) files.set(name, raw);
      else if (method === 8) files.set(name, zlib.inflateRawSync(raw));
    } catch { /* 损坏条目跳过 */ }
  }
  return files;
}

/* ===================== XLSX 解析 ===================== */

function colToIndex(letters) {
  let n = 0;
  for (const ch of String(letters).toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function indexToCol(i) {
  let s = '';
  let n = i + 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function textRuns(xml) {
  // 取 <t> 文本（富文本会有多个 <t> 段，按顺序拼起来）
  let out = '';
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(xml))) out += decodeXml(m[1]);
  return out;
}

function parseSharedStrings(xml) {
  const out = [];
  if (!xml) return out;
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml))) out.push(textRuns(m[1]));
  return out;
}

function resolveTarget(target) {
  const t = String(target || '').replace(/\\/g, '/');
  if (t.startsWith('/')) return t.slice(1);
  if (t.startsWith('xl/')) return t;
  return 'xl/' + t;
}

function parseCellValue(cellAttrs, inner, shared) {
  const t = (cellAttrs.match(/\bt="([^"]+)"/) || [])[1] || '';
  if (t === 'inlineStr') {
    const is = (inner.match(/<is\b[^>]*>([\s\S]*?)<\/is>/) || [])[1];
    return is != null ? textRuns(is) : '';
  }
  const vm = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
  const raw = vm ? decodeXml(vm[1]) : '';
  if (t === 's') return shared[Number(raw)] != null ? shared[Number(raw)] : '';
  if (t === 'b') return raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw;
  if (t === 'str' || t === 'e') return raw;
  return raw;
}

function parseSheetXml(xml, shared) {
  const rows = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml)) && rows.length < MAX_ROWS) {
    const cells = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[2])) && cells.length < MAX_COLS) {
      const attrs = cm[1] || '';
      const ref = (attrs.match(/\br="([A-Z]+)\d+"/i) || [])[1];
      const col = ref ? colToIndex(ref) : cells.length;
      if (col < MAX_COLS) cells[col] = parseCellValue(attrs, cm[2] || '', shared);
    }
    rows.push(cells);
  }
  return rows;
}

export function parseXlsx(buf) {
  const files = readZip(buf);
  const wbXml = files.get('xl/workbook.xml');
  if (!wbXml) throw new Error('不是有效的 XLSX 文件（缺少 workbook）');
  const wbText = wbXml.toString('utf8');
  const firstSheet = wbText.match(/<sheet\b([^>]*)\/?>/);
  let sheetName = 'Sheet1';
  let sheetPath = '';
  if (firstSheet) {
    sheetName = decodeXml((firstSheet[1].match(/\bname="([^"]*)"/) || [])[1] || 'Sheet1');
    const rid = (firstSheet[1].match(/\br:id="([^"]*)"/) || [])[1] || '';
    if (rid) {
      const rels = (files.get('xl/_rels/workbook.xml.rels') || Buffer.from('')).toString('utf8');
      const relRe = /<Relationship\b([^>]*)\/?>/g;
      let m;
      while ((m = relRe.exec(rels))) {
        const id = (m[1].match(/\bId="([^"]*)"/) || [])[1];
        if (id === rid) { sheetPath = resolveTarget((m[1].match(/\bTarget="([^"]*)"/) || [])[1]); break; }
      }
    }
  }
  if (!sheetPath || !files.has(sheetPath)) {
    const k = [...files.keys()].find((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    if (k) sheetPath = k;
  }
  const sheetXmlBuf = files.get(sheetPath);
  if (!sheetXmlBuf) throw new Error('XLSX 里没有找到工作表');
  const shared = parseSharedStrings((files.get('xl/sharedStrings.xml') || Buffer.from('')).toString('utf8'));
  let rows = parseSheetXml(sheetXmlBuf.toString('utf8'), shared)
    .map((r) => { const out = []; for (let i = 0; i < (r ? r.length : 0); i++) out.push(r[i] == null ? '' : String(r[i])); return out; });
  // 去掉全空行
  rows = rows.filter((r) => r.some((c) => String(c).trim() !== ''));
  if (!rows.length) throw new Error('表格是空的');
  const width = Math.min(MAX_COLS, rows.reduce((m, r) => Math.max(m, r.length), 0));
  rows = rows.map((r) => { const out = []; for (let i = 0; i < width; i++) out.push(r[i] == null ? '' : String(r[i])); return out; });
  return finalizeTable(rows, sheetName);
}

/* ===================== CSV 解析 ===================== */

export function parseCsv(text) {
  let s = String(text || '');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  // 分隔符看前 20 个非空行：表格上方可能有表名/标题行（不含分隔符），不能只看第一行
  const sampleLines = s.split(/\r?\n/).slice(0, 20).filter((l) => l.trim());
  const tabLines = sampleLines.filter((l) => l.includes('\t')).length;
  const commaLines = sampleLines.filter((l) => l.includes(',')).length;
  const delim = tabLines > 0 && tabLines >= commaLines ? '\t' : ',';
  const rows = [];
  let row = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
      } else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some((c) => String(c).trim() !== '')) rows.push(row);
      row = [];
      if (rows.length > MAX_ROWS) break;
    } else cur += ch;
  }
  if (cur !== '' || row.length) {
    row.push(cur);
    if (row.some((c) => String(c).trim() !== '')) rows.push(row);
  }
  if (!rows.length) throw new Error('表格是空的');
  const width = Math.min(MAX_COLS, rows.reduce((m, r) => Math.max(m, r.length), 0));
  const norm = rows.slice(0, MAX_ROWS).map((r) => { const out = []; for (let i = 0; i < width; i++) out.push(r[i] == null ? '' : String(r[i])); return out; });
  return finalizeTable(norm, 'CSV');
}

function finalizeTable(rows, sheetName) {
  const headers = (rows[0] || []).map((h, i) => String(h).trim() || `列${i + 1}`);
  const dataRows = rows.slice(1);
  // rawRows 保留原表（含表头前的表名/标题行），供名单导入自动识别真正的表头行；其它调用方无需关心
  return { sheetName, headers, dataRows, rawRows: rows };
}

/** 按文件名解析上传的表格（.xlsx / .xlsm / .csv；.xls 不支持） */
export function parseTable(buf, filename = '') {
  const name = String(filename || '').toLowerCase();
  if (name.endsWith('.xls') && !name.endsWith('.xlsx') && !name.endsWith('.xlsm')) {
    throw new Error('暂不支持旧版 .xls 格式，请在 Excel / WPS 里另存为 .xlsx 或 .csv 后再上传');
  }
  if (name.endsWith('.csv') || name.endsWith('.tsv')) return parseCsv(buf.toString('utf8'));
  const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;
  if (isZip) return parseXlsx(buf);
  if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) throw new Error('文件不是有效的 XLSX（可能已损坏）');
  return parseCsv(buf.toString('utf8'));
}

/* ===================== XLSX 生成 ===================== */

function zipDeflate(entries, now = new Date()) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const year = Math.max(1980, now.getFullYear());
  const time = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xffff;
  const date = (((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
  for (const e of entries) {
    const name = Buffer.from(e.path, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    const comp = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    centrals.push(cd, name);
    offset += local.length + name.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function sheetSafeName(name) {
  const s = String(name || '').replace(/[\\\/\[\]:*?]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31);
  return s || 'Sheet1';
}

/**
 * 生成 XLSX 文件。
 * @param {{ sheetName?: string, aoa: (string|number)[][], fillRows?: Iterable<number> }} opts
 *   fillRows 为 aoa 的 0 基行下标（含表头行），整行填淡黄底色 FFF3C4（用于未匹配行标黄）
 * @returns {Buffer}
 */
export function buildXlsx({ sheetName = 'Sheet1', aoa = [], fillRows = [] }) {
  const rows = Array.isArray(aoa) ? aoa : [];
  const fillSet = new Set(fillRows);
  const colCount = Math.max(1, rows.reduce((m, r) => Math.max(m, (r || []).length), 0));
  const widths = [];
  for (let c = 0; c < colCount; c++) {
    let maxLen = 4;
    for (const r of rows) {
      const v = String((r || [])[c] ?? '');
      let len = 0;
      for (const ch of v) len += /[\u2e80-\uffff]/.test(ch) ? 2 : 1;
      if (len > maxLen) maxLen = len;
    }
    widths.push(Math.max(8, Math.min(24, maxLen + 2)));
  }

  const colsXml = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const rowsXml = rows.map((r, ri) => {
    const cells = [];
    for (let ci = 0; ci < colCount; ci++) {
      const v = (r || [])[ci];
      const ref = `${indexToCol(ci)}${ri + 1}`;
      const style = fillSet.has(ri) ? ' s="1"' : '';
      if (v == null || v === '') {
        if (fillSet.has(ri)) cells.push(`<c r="${ref}"${style}/>`);
        continue;
      }
      if (typeof v === 'number' && Number.isFinite(v)) {
        cells.push(`<c r="${ref}"${style}><v>${v}</v></c>`);
      } else if (typeof v === 'boolean') {
        cells.push(`<c r="${ref}" t="b"${style}><v>${v ? 1 : 0}</v></c>`);
      } else {
        cells.push(`<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${escapeXml(v)}</t></is></c>`);
      }
    }
    return `<row r="${ri + 1}">${cells.join('')}</row>`;
  }).join('');

  const sheetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + (colsXml ? `<cols>${colsXml}</cols>` : '')
    + `<sheetData>${rowsXml}</sheetData></worksheet>`;

  const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="1"><font><sz val="11"/><name val="宋体"/></font></fonts>'
    + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF3C4"/><bgColor indexed="64"/></patternFill></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    + '<xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyFill="1"/></cellXfs>'
    + '<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>';

  const workbookXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets><sheet name="${escapeXml(sheetSafeName(sheetName))}" sheetId="1" r:id="rId1"/></sheets></workbook>`;

  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '</Relationships>';

  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>';

  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '</Types>';

  return zipDeflate([
    { path: '[Content_Types].xml', data: contentTypes },
    { path: '_rels/.rels', data: rootRels },
    { path: 'xl/workbook.xml', data: workbookXml },
    { path: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { path: 'xl/styles.xml', data: stylesXml },
    { path: 'xl/worksheets/sheet1.xml', data: sheetXml },
  ]);
}
