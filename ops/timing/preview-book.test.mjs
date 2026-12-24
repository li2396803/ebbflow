import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { parseSzseReport } from "../../lib/szse-report.mjs";
import { validate } from "./validate.mjs";
import { previewBook } from "./preview-book.mjs";

const raw = new URL("../../data/szse/raw/", import.meta.url);
function fixture(target) {
  const bytes = readFileSync(new URL(target + ".xlsx", raw));
  const metadata = JSON.parse(readFileSync(new URL(target + ".metadata.json", raw)));
  const { count, pairs } = validate("szse", metadata, target);
  return { bytes, meta: { target, count, pairs } };
}

test("晚间快报逐行对照生产解析器，覆盖存档整表及所有首页", async () => {
  const files = readdirSync(raw).filter(f => f.endsWith(".xlsx"));
  assert.ok(files.length >= 6);
  for (const file of files) {
    const target = file.slice(0, -5);
    const { bytes, meta } = fixture(target);
    const report = await parseSzseReport(bytes, { date: target, expectedCount: meta.count });
    assert.deepEqual(await previewBook(new Uint8Array(bytes), meta), Object.entries(report.shares).sort(), target);
  }
});

const { bytes, meta } = fixture("2026-12-17");
const [first, ...others] = meta.pairs;
test("目标日、交易所计数和首页逐只核对，拒绝空表及同数异值", async () => {
  const wrong = [
    { target: "2026-12-16" }, { target: "2026-12-20" }, { count: 0 }, { count: meta.count - 1 },
    { count: meta.count + 1 }, { pairs: [] }, { pairs: [first, first] },
    { pairs: [[first[0], first[1] + 1], ...others] }, { pairs: [["199999", 0]] },
    { pairs: [[first[0], null]] }, { pairs: [[first[0], NaN]] },
  ];
  for (const diff of wrong) await assert.rejects(previewBook(bytes, { ...meta, ...diff }));
});

// 仅在内存中重打包原模板的末张表，保持描述符/目录一致，防止只测到外层 ZIP 拒绝。
function withSheet(transform, sizeOverride) {
  const directory = bytes.readUInt32LE(bytes.length - 6);
  const tail = Buffer.from(bytes.subarray(directory));
  const path = "xl/worksheets/sheet1.xml";
  const entry = tail.indexOf(path) - 46;
  const start = tail.readUInt32LE(entry + 42) + 30 + path.length;
  const sheet = inflateRawSync(bytes.subarray(start, directory - 16)).toString();
  const changed = Buffer.from(transform(sheet));
  const compressed = deflateRawSync(changed);
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50);
  descriptor.writeUInt32LE(crc32(changed), 4);
  descriptor.writeUInt32LE(compressed.length, 8);
  descriptor.writeUInt32LE(sizeOverride ?? changed.length, 12);
  descriptor.copy(tail, entry + 16, 4);
  tail.writeUInt32LE(start + compressed.length + 16, tail.length - 6);
  return Buffer.concat([bytes.subarray(0, start), compressed, descriptor, tail]);
}

test("仅兼容 B 列显式保留的代码尾随空格，跨模板重复仍拒绝", async () => {
  const replaceCode = text => withSheet(xml => xml.replace("<t>158000</t>", text));
  const padded = replaceCode('<t xml:space="preserve">158000  </t>');
  assert.deepEqual(await previewBook(padded, meta), await previewBook(bytes, meta));
  for (const bad of ['<t>158000  </t>', '<t xml:space="preserve"> 158000</t>',
    '<t xml:space="preserve">15800 0 </t>', '<t xml:space="preserve">158001  </t>',
    '<t xml:space="preserve">158000\t</t>']) {
    await assert.rejects(previewBook(replaceCode(bad), meta), /bad-row/);
  }
});

test("不允许异型表、未知单位、重复代码、错行、负数、公式和表尾错误日期", async () => {
  const changes = [
    xml => xml.replace(/<row r="2">[\s\S]*<\/sheetData>/, "</sheetData>"),
    xml => xml.replace("基金规模(份)", "基金规模(元)"),
    xml => xml.replace(">158001<", ">158000<"),
    xml => xml.replace(">159998<", ">519998<"),
    xml => xml.replace('r="D785"', 'r="D784"'),
    xml => xml.replace(">1634255354.00<", ">-1<"),
    xml => xml.replace(">1634255354.00<", ">1e10<"),
    xml => xml.replace(">1634255354.00<", "><f>1+1</f><"),
    xml => xml.replace(/(r="A785".*?)2026-12-17/, "$1" + "2026-12-16"),
  ];
  for (const change of changes) await assert.rejects(previewBook(withSheet(change), meta), /bad-row|bad-unit/);
});

test("拒绝截断、校验值损坏和虚报解压长度", async () => {
  await assert.rejects(previewBook(bytes.subarray(0, bytes.length - 1), meta));
  const badCrc = Buffer.from(bytes);
  const directory = badCrc.readUInt32LE(badCrc.length - 6);
  badCrc[directory - 12] ^= 1;
  badCrc[badCrc.lastIndexOf("xl/worksheets/sheet1.xml") - 46 + 16] ^= 1;
  await assert.rejects(previewBook(badCrc, meta), /bad-crc/);
  await assert.rejects(previewBook(withSheet(x => x, 2048), meta), /oversized-sheet/);
  await assert.rejects(previewBook(withSheet(x => x, 600000), meta), /bad-entry/);
});
