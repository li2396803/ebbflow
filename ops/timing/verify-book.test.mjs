import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { verifyBook, verifyBooks } from "./verify-book.mjs";

const fixture = name => readFileSync(new URL(`../../tests/fixtures/${name}.xlsx`, import.meta.url));
const target = "2026-12-17", at = "2026-12-18T01:08:00.000Z";
const sample = {
  target, at, count: 784, pairs: [["158000", 2192.58], ["158001", 10239.2624]],
  base64: fixture("szse-history-2026-12-17").toString("base64"),
};
const run = input => JSON.parse(execFileSync(process.execPath, [
  fileURLToPath(new URL("./verify-book.mjs", import.meta.url)),
], { input: JSON.stringify(input), encoding: "utf8" }));

test("stdin 验证官方 784 行，摘要基于所有规范化份额，单份仍返回数组", () => {
  assert.deepEqual(run(sample), [{ target, at, book: {
    start: at, at, state: "seen", date: target, count: 784, checked: 784,
    digest: "dbc0a76f30f8c75c7285d739e47522f97e4eb3cf4d3fcaf586226f502c7d7faa",
  } }]);
});

test("数组逐份隔离错误，保留原始探测起止时间和缓存年龄", () => {
  const start = "2026-12-18T01:07:57.000Z";
  const [bad, good] = run([{ ...sample, base64: "bad!" }, { ...sample, start, age: 12 }]);
  assert.equal(bad.book.code, "INVALID_BASE64");
  assert.equal(good.book.state, "seen");
  assert.equal(good.book.start, start);
  assert.equal(good.book.at, at);
  assert.equal(good.book.age, 12);
});

test("有效表头但无数据，仅当首页也为空才能记录未见", async () => {
  const files = unzipSync(fixture("szse-report-shares"));
  const path = "xl/worksheets/sheet1.xml";
  files[path] = strToU8(strFromU8(files[path]).replace(/<row r="2">.*<\/sheetData>/s, "</sheetData>"));
  const base64 = Buffer.from(zipSync(files)).toString("base64");
  const [conflict, empty] = await verifyBooks([{ ...sample, base64 }, { ...sample, base64, count: 0, pairs: [] }]);
  assert.equal(conflict.book.state, "error");
  assert.equal(conflict.book.code, "EMPTY_BOOK_WITH_METADATA");
  assert.deepEqual(empty.book, { start: at, at, age: undefined, state: "absent", date: null, count: 0, checked: 0 });
});

test("不采信错误日期、记录数、首页份额、重复代码和损坏的工作簿", async () => {
  for (const [change, code] of [
    [{ target: "2026-12-18" }, "DATE_MISMATCH"],
    [{ count: 783 }, "COUNT_MISMATCH"],
    [{ pairs: [["158000", 2193]] }, "METADATA_MISMATCH"],
    [{ pairs: [sample.pairs[0], sample.pairs[0]] }, "INVALID_METADATA"],
    [{ base64: "YWJj", count: 0, pairs: [] }, "INVALID_XLSX"],
    [{ base64: fixture("szse-report-shares").toString("base64") }, "LOW_COVERAGE"],
  ]) {
    const { book } = await verifyBook({ ...sample, ...change });
    assert.equal(book.state, "error");
    assert.equal(book.code, code);
    assert.equal(book.digest, undefined);
  }
});
