// 离线 HTTP 回归：夹具站点和更新子进程都位于独立临时目录，不读写用户的数据文件。
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, assertEq, assert } from "../framework.mjs";
import { refreshDue } from "../../server/app.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));

test("自动保鲜按北京时间判断盘中与跨日，不依赖服务器所在时区", () => {
  const mark = { at: "2026-12-16T20:00:00Z", lastTradeDate: "2026-12-16" };
  // 12/17 周四 10:00 北京时间：已有 6 小时的数据，盘中不应抢跑。
  assertEq(refreshDue(mark, Date.parse("2026-12-17T02:00:00Z")), false);
  assertEq(refreshDue(mark, Date.parse("2026-12-17T08:00:00Z")), true);
  const weekend = { at: "2026-12-18T16:00:00Z", lastTradeDate: "2026-12-18" };
  // 北京已是周六；不能把周五误认作今天并套用 6 小时阈值。
  assertEq(refreshDue(weekend, Date.parse("2026-12-18T17:00:00Z")), true);
  assertEq(refreshDue({ at: "invalid" }), true);
});

test("本地服务：静态协商、编码后的行业名、刷新跳过与正常关闭", async () => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "ebb-http-"));
  let app;
  try {
    for (const dir of ["lib", "server", "scripts", "data", "site/data/legacy"]) {
      await fs.mkdir(path.join(fixture, dir), { recursive: true });
    }
    for (const file of ["lib/signature.mjs", "lib/db.mjs", "server/app.mjs", "package.json"]) {
      await fs.copyFile(path.join(repo, file), path.join(fixture, file));
    }
    await fs.writeFile(path.join(fixture, "site/index.html"), "<title>Ebbflow</title>");
    await fs.writeFile(path.join(fixture, "site/data/legacy/charts-100%.json"), JSON.stringify({ found: true }));
    await fs.writeFile(path.join(fixture, "site/data/subs.json"), JSON.stringify({ "分红100%": { code: "example" } }));
    await fs.writeFile(path.join(fixture, "data/lastrun.json"), JSON.stringify({ lastTradeDate: "2025-12-01" }));
    await fs.writeFile(path.join(fixture, "scripts/update.mjs"), 'console.log("[09:00] 已跳过：locked");');
    const { createApp } = await import(pathToFileURL(path.join(fixture, "server/app.mjs")).href);
    app = createApp({ port: 0, autoRefresh: false, log() {} });
    const ready = once(app.server, "listening");
    app.listen();
    await ready;
    const base = "http://127.0.0.1:" + app.server.address().port;
    const get = (p, init = {}) => fetch(base + p, { ...init, signal: AbortSignal.timeout(5000) });

    const home = await get("/", { headers: { "Accept-Encoding": "br;q=0, gzip" } });
    assertEq(home.status, 200);
    assertEq(home.headers.get("content-encoding"), "gzip");
    assertEq(await home.text(), "<title>Ebbflow</title>");
    const cached = await get("/", { headers: { "If-None-Match": home.headers.get("etag") } });
    assertEq(cached.status, 304);
    assertEq(cached.headers.get("vary"), "Accept-Encoding");
    const raw = await get("/", { headers: { "Accept-Encoding": "br;q=0,gzip;q=0" } });
    assertEq(raw.headers.get("content-encoding"), null);
    assertEq(await raw.text(), "<title>Ebbflow</title>");

    const sub = await get("/api/sub/" + encodeURIComponent("分红100%"));
    assertEq(sub.status, 200);
    assertEq((await sub.json()).code, "example");
    const legacy = await get("/api/legacy/charts/" + encodeURIComponent("100%"));
    assertEq((await legacy.json()).found, true);

    // 沪市份额已披露但当日未有收盘报价，应返回该代码最近有效收盘及真实日期。
    await fs.writeFile(path.join(fixture, "site/data/meta.json"), JSON.stringify({ lastTradeDate: "2026-12-17" }));
    const { openDb } = await import(pathToFileURL(path.join(fixture, "lib/db.mjs")).href);
    const quotesDb = openDb();
    try {
      const put = quotesDb.prepare("INSERT INTO quote(code,date,close) VALUES(?,?,?)");
      put.run("510300", "2026-12-16", 3.8);
      put.run("510300", "2026-12-17", null);
      put.run("510300", "2026-12-18", 4.1);
    } finally { quotesDb.close(); }
    const price = (await (await get("/api/quote?codes=510300")).json()).quotes["510300"];
    assertEq(price.price, 3.8);
    assertEq(price.at, "2026-12-16");
    assertEq(price.realtime, false);

    const probe = await get("/api/refresh", { method: "HEAD" });
    assertEq(probe.status, 405);
    assertEq((await (await get("/api/status")).json()).lastRefresh, null);
    const result = await (await get("/api/refresh", { method: "POST" })).json();
    assertEq(result.skipped, "locked");
    assert(!("last" in result));
    assertEq((await (await get("/api/status")).json()).lastRefresh.result.skipped, "locked");
  } finally {
    // 通过公开 close 接口验证回调确实收到；限时避免旧实现使测试永久等待。
    try {
      if (app?.server.listening) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("close 回调未执行")), 5000);
          app.close((err) => { clearTimeout(timer); if (err) reject(err); else resolve(); });
        });
      }
    } finally {
      await fs.rm(fixture, { recursive: true, force: true });
    }
  }
});
