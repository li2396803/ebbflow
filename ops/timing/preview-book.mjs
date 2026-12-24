// 深交所历史规模晚间预览。只识别存档实测的单工作表、内联文本模板。
// 模板变更时停发预览，正式库继续由 Node 的完整 XLSX 校验器处理。
import { trading } from "../watchdog/calendar.mjs";

const decoder = new TextDecoder("utf-8", { fatal: true });
const entries = [
  "[Content_Types].xml", "_rels/.rels", "docProps/app.xml", "docProps/core.xml",
  "xl/sharedStrings.xml", "xl/styles.xml", "xl/workbook.xml", "xl/_rels/workbook.xml.rels",
  "xl/worksheets/sheet1.xml",
];
const maxBytes = 512 * 1024;

// 固定模板使用带数据描述符的 DEFLATE。只解压 sheet1，拒绝额外工作表和重叠区段。
function sheetEntry(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 1024 || bytes.length > maxBytes) throw Error("bad-xlsx");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  const end = bytes.length - 22;
  const directory = u32(end + 16);
  if (u32(end) !== 0x06054b50 || u32(end + 4) || u16(end + 20) ||
      u16(end + 8) !== entries.length || u16(end + 10) !== entries.length ||
      directory + u32(end + 12) !== end) throw Error("bad-directory");

  let central = directory, local = 0;
  let sheet;
  for (const name of entries) {
    const size = u32(central + 24), packed = u32(central + 20), crc = u32(central + 16);
    const data = local + 30 + name.length;
    const descriptor = data + packed;
    if (!size || size > maxBytes || !packed || descriptor + 16 > directory ||
        u32(central) !== 0x02014b50 || u32(central + 42) !== local ||
        u16(central + 8) !== 0x0808 || u16(central + 10) !== 8 ||
        u16(central + 28) !== name.length || u32(central + 30) || u16(central + 34) ||
        decoder.decode(bytes.subarray(central + 46, central + 46 + name.length)) !== name ||
        u32(local) !== 0x04034b50 || u16(local + 6) !== 0x0808 || u16(local + 8) !== 8 ||
        u16(local + 26) !== name.length || u16(local + 28) ||
        decoder.decode(bytes.subarray(local + 30, data)) !== name ||
        u32(descriptor) !== 0x08074b50 || u32(descriptor + 4) !== crc ||
        u32(descriptor + 8) !== packed || u32(descriptor + 12) !== size) throw Error("bad-entry");
    if (name === "xl/worksheets/sheet1.xml") sheet = { body: bytes.subarray(data, descriptor), size, crc };
    central += 46 + name.length;
    local = descriptor + 16;
  }
  if (!sheet || central !== end || local !== directory) throw Error("bad-layout");
  return sheet;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

async function readSheet({ body, size, crc }) {
  const output = new Uint8Array(size);
  const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  let pos = 0;
  for await (const chunk of stream) {
    if (pos + chunk.length > size) throw Error("oversized-sheet");
    output.set(chunk, pos);
    pos += chunk.length;
  }
  if (pos !== size) throw Error("short-sheet");
  let check = -1;
  for (let i = 0; i < size; i++) check = (check >>> 8) ^ crcTable[(check ^ output[i]) & 255];
  if ((~check >>> 0) !== crc) throw Error("bad-crc");
  return decoder.decode(output);
}

const prefix = '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1"/>' +
  '<sheetViews><sheetView workbookViewId="0" tabSelected="true"/></sheetViews>' +
  '<sheetFormatPr defaultRowHeight="15.0" baseColWidth="10"/>' +
  '<cols><col min="3" max="3" width="30.0" customWidth="true"/></cols><sheetData>\n' +
  '<row r="1">\n<c r="A1" s="1" t="inlineStr"><is><t>日期</t></is></c>' +
  '<c r="B1" s="1" t="inlineStr"><is><t>基金代码</t></is></c>' +
  '<c r="C1" s="1" t="inlineStr"><is><t>基金简称</t></is></c>' +
  '<c r="D1" s="1" t="inlineStr"><is><t>基金规模(';
const suffix = '</sheetData><pageMargins bottom="0.75" footer="0.3" header="0.3" left="0.7" right="0.7" top="0.75"/></worksheet>';
const rowPattern = '<row r="(\\d{1,4})">\n' +
  '<c r="A\\1" s="2" t="inlineStr"><is><t>(\\d{4}-\\d\\d-\\d\\d)</t></is></c>' +
  // 12/23 晚间同一模板的部分代码保留了尾随空格，仅兼容显式 preserve 的六位数字。
  '<c r="B\\1" s="2" t="inlineStr"><is>(?:<t>(1\\d{5})|<t xml:space="preserve">(1\\d{5}) {1,8})</t></is></c>' +
  '<c r="C\\1" s="2" t="inlineStr"><is><t>[^<>\r\n]{1,128}</t></is></c>' +
  '<c r="D\\1" s="2" t="inlineStr"><is><t>(\\d{1,16}(?:\\.\\d{1,4})?)</t></is></c></row>\n';

export async function previewBook(bytes, { target, count, pairs }) {
  if (!trading(target) || !Number.isSafeInteger(count) || count < 100 || count > 2000 ||
      !Array.isArray(pairs) || pairs.length < 1 || pairs.length > count) throw Error("bad-metadata");
  const xml = await readSheet(sheetEntry(bytes));
  if (!xml.startsWith(prefix)) throw Error("bad-template");
  const headerEnd = /(万份|份)\)<\/t><\/is><\/c><\/row>\n/y;
  headerEnd.lastIndex = prefix.length;
  const unit = headerEnd.exec(xml)?.[1];
  if (!unit) throw Error("bad-unit");
  // 粘连匹配必须完整消费每一行，不能跳过未知单元格、公式、空行或错误日期。
  const row = new RegExp(rowPattern, "y");
  row.lastIndex = headerEnd.lastIndex;
  const shares = new Map();
  for (let i = 2; i <= count + 1; i++) {
    const cells = row.exec(xml);
    if (!cells || cells[1] !== String(i) || cells[2] !== target) throw Error("bad-row");
    const code = cells[3] ?? cells[4];
    if (shares.has(code)) throw Error("bad-row");
    const value = Number(cells[5]);
    const wan = unit === "份" ? value / 10000 : value;
    if (unit === "份" ? !Number.isSafeInteger(value) : wan * 10000 > Number.MAX_SAFE_INTEGER) throw Error("bad-amount");
    shares.set(code, wan);
  }
  if (xml.slice(row.lastIndex) !== suffix) throw Error("bad-row-count");
  const seen = new Set();
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) throw Error("bad-pair");
    const [code, wan] = pair;
    // 与 checkSzseMetadata 同口径，首页万份截至小数两位，误差必须小于 100 份。
    if (!shares.has(code) || seen.has(code) || !Number.isFinite(wan) || wan < 0 ||
        Math.abs(Math.round(wan * 10000) - Math.round(shares.get(code) * 10000)) >= 100) throw Error("page-mismatch");
    seen.add(code);
  }
  return [...shares].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}
