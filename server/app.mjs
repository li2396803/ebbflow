// 本地服务：静态站点 + JSON API + 数据自动保鲜
//
//   GET  /api/meta              站点元信息（最新交易日、区间、来源、告警）
//   GET  /api/charts/:catKey    某大类的三张图数据（c1/c2/c3）
//   GET  /api/tables            首页三张表 + 全量排行
//   GET  /api/subs              全部细分行业明细（成分 ETF）
//   GET  /api/sub/:name         单个细分行业明细（name 需 encodeURIComponent）
//   GET  /api/index             搜索索引
//   GET  /api/quality           数据质量/交叉校验摘要
//   GET  /api/status            服务与刷新状态
//   GET/POST /api/refresh           手动触发一次增量更新
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import zlib from "node:zlib";
import { SIGNATURE, FINGERPRINT } from "../lib/signature.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SITE = path.join(ROOT, "site");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".csv": "text/csv; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};
const CACHE_TTL = 45_000;
const DATA_DIR = path.join(SITE, "data");

/** 数据文件缓存（按 mtime 失效）：/api/* 直接复用构站产物，避免每次请求都跑同步 SQLite */
const fileCache = new Map();
const gzCache = new Map(); // path -> { mtimeMs, raw, gz }

/** 选择实际可用且未被客户端禁用的编码。未指定 identity 权重时优先压缩。 */
function chooseEncoding(header, compressible) {
  const q = new Map();
  for (const item of (header || "").toLowerCase().split(",")) {
    const [name, ...params] = item.trim().split(";");
    if (!name) continue;
    const weight = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const n = weight === undefined ? 1 : Number(weight.slice(2));
    q.set(name, Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0);
  }
  const weight = (name) => q.get(name) ?? q.get("*") ?? 0;
  const codings = compressible ? ["br", "gzip"].filter((n) => weight(n) > 0).sort((a,b) => weight(b)-weight(a)) : [];
  const identity = q.get("identity") ?? (q.get("*") === 0 ? 0 : 1);
  if (codings.length && (!q.has("identity") || weight(codings[0]) >= identity)) return codings[0];
  return identity > 0 ? "identity" : null;
}

/** 发送文件：支持 gzip 预压缩缓存 + ETag/304 + 长缓存，本地加载快 2~3 倍 */
async function sendFile(req, res, file, { cacheControl = "public, max-age=600", extra = {} } = {}) {
  try {
    const st = await fs.promises.stat(file);
    const etag = `W/"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ...extra, ETag: etag, "Cache-Control": cacheControl, Vary: "Accept-Encoding" });
      return res.end();
    }
    let hit = gzCache.get(file);
    if (!hit || hit.mtimeMs !== st.mtimeMs) {
      const raw = await fs.promises.readFile(file);
      const compressible = /\.(json|js|css|svg|html|txt)$/i.test(file);
      const gz = compressible ? zlib.gzipSync(raw, { level: 6 }) : null;
      const br = compressible ? zlib.brotliCompressSync(raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      }) : null;
      hit = { mtimeMs: st.mtimeMs, raw, gz, br };
      gzCache.set(file, hit);
      if (gzCache.size > 64) gzCache.delete(gzCache.keys().next().value);
    }
    const coding = chooseEncoding(req.headers["accept-encoding"], !!hit.gz);
    if (!coding) {
      res.writeHead(406, { ...extra, Vary: "Accept-Encoding" });
      return res.end();
    }
    const body = coding === "br" ? hit.br : coding === "gzip" ? hit.gz : hit.raw;
    const headers = {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Content-Length": body.length,
      ETag: etag,
      "Cache-Control": cacheControl,
      "Access-Control-Allow-Origin": "*",
      Vary: "Accept-Encoding",
      ...extra,
    };
    if (coding !== "identity") headers["Content-Encoding"] = coding;
    res.writeHead(200, headers);
    res.end(body);
  } catch {
    res.writeHead(404, extra);
    res.end("not found");
  }
}

async function readData(name, dir = DATA_DIR) {
  // 限制在目标目录内：/api/legacy/../xxx 这类请求不能读到目录外的 JSON
  const base = path.resolve(dir);
  const f = path.resolve(base, name + ".json");
  const rel = path.relative(base, f);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const key = `${base}|${name}`; // 不同目录同名文件（data/meta 与 legacy/meta）不能共用缓存
  try {
    const st = await fs.promises.stat(f);
    const hit = fileCache.get(key);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.buf;
    const buf = await fs.promises.readFile(f);
    fileCache.set(key, { mtimeMs: st.mtimeMs, buf });
    return buf;
  } catch {
    return null;
  }
}

async function readJson(name, dir) {
  const buf = await readData(name, dir);
  if (!buf) return null;
  if (buf.parsed !== undefined) return buf.parsed;
  try {
    const obj = JSON.parse(buf.toString("utf8"));
    buf.parsed = obj;
    return obj;
  } catch {
    return null;
  }
}

/** 沪深交易时段始终用北京时间（UTC+8），不继承服务所在机器的时区。 */
export function refreshDue(mark, now = Date.now()) {
  const age = now - Date.parse(mark?.at);
  if (!Number.isFinite(age) || age < 0) return true;
  const shanghai = new Date(now + 8 * 3600_000);
  const weekday = shanghai.getUTCDay();
  const minute = shanghai.getUTCHours() * 60 + shanghai.getUTCMinutes();
  if (weekday >= 1 && weekday <= 5 && minute >= 555 && minute < 905) return age > 20 * 3600_000;
  if (mark.lastTradeDate === shanghai.toISOString().slice(0, 10)) return age > 6 * 3600_000;
  return age > 30 * 60_000;
}

export function createApp({ port = 5188, host = "127.0.0.1", autoRefresh = true, log = console.log } = {}) {
  let db = null;
  let cache = null;
  let refreshing = false;
  let lastRefresh = null;
  let lastError = null;

  async function getDb() {
    if (!db) db = (await import("../lib/db.mjs")).openDb();
    return db;
  }
  async function invalidate() {
    cache = null;
  }
  /** 兜底：数据文件缺失时（比如刚 clone 还没构站）才回落到动态构建 */
  async function payloadsFallback() {
    if (cache && Date.now() - cache.at < CACHE_TTL) return cache.p;
    const { buildAllPayloads } = await import("../lib/payloads.mjs");
    const p = buildAllPayloads(await getDb(), { updatedAt: lastRefresh?.at });
    cache = { at: Date.now(), p };
    return p;
  }

  async function refresh(reason) {
    if (refreshing) return { skipped: "already-running" };
    refreshing = true;
    const t0 = Date.now();
    try {
      // 用子进程跑更新：重算是最长 20s 的同步 SQLite 工作，放在主进程会卡住所有请求
      const r = await new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(ROOT, "scripts", "update.mjs")], {
          cwd: ROOT,
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (d) => { out += d.toString(); });
        child.stderr.on("data", (d) => { out += d.toString(); });
        child.on("close", (code) => {
          const last = out.trim().split("\n").filter(Boolean).slice(-1)[0] || "";
          resolve({ code, last, out });
        });
        child.on("error", (e) => resolve({ code: -1, last: String(e.message), out }));
      });
      if (r.code !== 0) throw new Error(r.last || `update 退出码 ${r.code}`);
      // 已有的标记可能是上一次成功的结果；优先识别本次子进程明确报告的跳过。
      const markFile = path.join(ROOT, "data", "lastrun.json");
      const why = /已跳过[:：]\s*(.+)/.exec(r.last)?.[1]?.trim();
      if (why || !fs.existsSync(markFile)) {
        lastRefresh = { at: new Date().toISOString(), ms: Date.now() - t0, result: { skipped: why || "更新未产生结果" } };
        lastError = null;
        log(`[refresh] ${reason} → 跳过：${why || "更新未产生 lastrun.json"}`);
        return { skipped: why || "no-result" };
      }
      const mark = JSON.parse(fs.readFileSync(markFile, "utf8"));
      lastRefresh = { at: new Date().toISOString(), ms: Date.now() - t0, result: { last: mark.lastTradeDate } };
      lastError = null;
      await invalidate();
      log(`[refresh] ${reason} → 最新交易日 ${mark.lastTradeDate}, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return { last: mark.lastTradeDate };
    } catch (e) {
      lastError = String(e?.message || e);
      log(`[refresh] 失败：${lastError}`);
      return { error: lastError };
    } finally {
      refreshing = false;
    }
  }

  function isStale() {
    if (!autoRefresh) return false;
    const mark = path.join(ROOT, "data", "lastrun.json");
    try {
      const j = JSON.parse(fs.readFileSync(mark, "utf8"));
      return refreshDue(j);
    } catch {
      return true;
    }
  }

  const baseHeaders = {
    "X-Powered-By": `${SIGNATURE.project}/${SIGNATURE.version}`,
    "X-Project-Author": SIGNATURE.author,
    "X-Project-Signature": FINGERPRINT,
  };
  const sendRaw = (res, code, buf) => {
    res.writeHead(code, { ...baseHeaders, "Content-Type": MIME[".json"], "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
    res.end(buf);
  };

  const json = (res, code, obj) => {
    res.writeHead(code, { ...baseHeaders, "Content-Type": MIME[".json"], "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
    res.end(JSON.stringify(obj));
  };

  const server = http.createServer(async (req, res) => {
    let url, p;
    try {
      url = new URL(req.url, "http://localhost");
      p = decodeURIComponent(url.pathname);
    } catch {
      return json(res, 400, { error: "invalid URL" });
    }
    try {
      if (p === "/api/status") {
        return json(res, 200, { ok: true, refreshing, lastRefresh, lastError, now: new Date().toISOString() });
      }
      if (p === "/api/refresh") {
        if (req.method !== "GET" && req.method !== "POST") {
          res.setHeader("Allow", "GET, POST");
          return json(res, 405, { error: "method not allowed" });
        }
        const r = await refresh(req.method === "POST" ? "手动" : "page");
        return json(res, 200, r);
      }
      // 旧口径（legacy）数据：/api/legacy/<name>
      if (p.startsWith("/api/legacy/")) {
        const name = p.slice("/api/legacy/".length);
        const LEGACY = path.join(DATA_DIR, "legacy");
        if (name.startsWith("charts/")) {
          const b = await readData(`charts-${name.slice(7)}`, LEGACY);
          return b ? sendRaw(res, 200, b) : json(res, 404, { error: "no legacy chart", key: name });
        }
        const b = await readData(name, LEGACY);
        return b ? sendRaw(res, 200, b) : json(res, 404, { error: "no legacy payload", name });
      }

      // 数据端点：优先直接读构站产物（零计算、按 mtime 缓存），缺失时才回落到动态构建
      if (p === "/api/meta") {
        const b = await readData("meta");
        if (b) return sendRaw(res, 200, b);
        return json(res, 200, (await payloadsFallback()).meta);
      }
      if (p === "/api/tables") {
        const b = await readData("tables");
        if (b) return sendRaw(res, 200, b);
        return json(res, 200, (await payloadsFallback()).tables);
      }
      if (p === "/api/market") {
        const b = await readData("market");
        if (b) return sendRaw(res, 200, b);
        const m = (await payloadsFallback()).market;
        return m ? json(res, 200, m) : json(res, 404, { error: "market not ready" });
      }
      if (p === "/api/subs") {
        const b = await readData("subs");
        if (b) return sendRaw(res, 200, b);
        return json(res, 200, (await payloadsFallback()).subs);
      }
      if (p === "/api/index") {
        const b = await readData("index");
        if (b) return sendRaw(res, 200, b);
        return json(res, 200, (await payloadsFallback()).index);
      }
      if (p === "/api/quality") {
        const b = await readData("quality");
        if (b) return sendRaw(res, 200, b);
        return json(res, 200, (await payloadsFallback()).quality);
      }
      if (p === "/api/quote") {
        // 按需实时报价：深市走交易所官方接口（逐只）；沪市官方实时接口不对公网开放，回落最近收盘价
        const codes = [...new Set(String(url.searchParams.get("codes") || "")
          .split(",")
          .map((x) => x.trim())
          .filter((x) => /^\d{6}$/.test(x)))].slice(0, 40);
        if (!codes.length) return json(res, 400, { error: "codes 必填（最多 40 个 6 位代码）" });
        const out = {};
        const sz = codes.filter((c) => !/^[56]/.test(c));
        const sh = codes.filter((c) => /^[56]/.test(c));
        await Promise.all(
          sz.map(async (code) => {
            try {
              const r = await fetch(`http://www.szse.cn/api/market/ssjjhq/getTimeData?marketId=1&code=${code}`, {
                signal: AbortSignal.timeout(8000),
                headers: { "User-Agent": "Mozilla/5.0", Referer: "https://www.szse.cn/" },
              });
              if (!r.ok) return;
              const j = await r.json();
              const d = j?.data;
              const price = [d?.close, d?.now].map(Number).find((n) => Number.isFinite(n) && n > 0);
              if (!price) return;
              out[code] = {
                code,
                name: d.name || "",
                price,
                amount: d.amount != null ? Number(d.amount) : null,
                at: j.datetime || null,
                market: "SZ",
                realtime: true,
              };
            } catch {}
          })
        );
        if (sh.length) {
          try {
            const meta = (await readJson("meta")) ?? null;
            const last = meta?.lastTradeDate || new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
            const qdb = await getDb();
            const recent = qdb.prepare("SELECT date, close, amount FROM quote WHERE code=? AND date<=? AND close>0 ORDER BY date DESC LIMIT 1");
            for (const code of sh) {
              const q = recent.get(code, last);
              if (!q) continue;
              out[code] = { code, price: q.close ?? null, amount: q.amount ?? null, at: q.date, market: "SH", realtime: false };
            }
          } catch {}
        }
        return json(res, 200, { at: new Date().toISOString(), quotes: out });
      }
      if (p.startsWith("/api/sub/")) {
        const name = p.slice("/api/sub/".length);
        const subs = (await readJson("subs")) ?? (await payloadsFallback()).subs;
        return subs && Object.hasOwn(subs, name) ? json(res, 200, { name, ...subs[name] }) : json(res, 404, { error: "no such sub", name });
      }
      if (p.startsWith("/api/charts/")) {
        const key = p.slice("/api/charts/".length);
        const b = await readData(`charts-${key}`);
        if (b) return sendRaw(res, 200, b);
        const charts = (await payloadsFallback()).charts;
        if (!Object.hasOwn(charts, key)) return json(res, 404, { error: "no such category", key, available: Object.keys(charts) });
        return json(res, 200, charts[key]);
      }
      if (p.startsWith("/api/")) return json(res, 404, { error: "unknown endpoint", path: p });

      // 静态资源
      if (p === "/" || p === "/index.html") {
        if (isStale()) refresh("页面访问");
      }
      let rel = p === "/" ? "/index.html" : p;
      const file = path.normalize(path.join(SITE, rel));
      // 用 path.relative 判断包含关系：Windows 下大小写/分隔符不同，字符串 startsWith 不可靠
      const relToSite = path.relative(SITE, file);
      if (!relToSite || relToSite.startsWith("..") || path.isAbsolute(relToSite)) {
        return json(res, 403, { error: "forbidden" });
      }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        if (rel === "/index.html") {
          res.writeHead(503, { "Content-Type": MIME[".html"] });
          return res.end("站点尚未构建，请先运行 npm run build");
        }
        return json(res, 404, { error: "not found", path: p });
      }
      // 静态资源统一走 sendFile：gzip + ETag/304 + 缓存
      return sendFile(req, res, file, {
        cacheControl: path.extname(file) === ".json" ? "no-cache" : "public, max-age=600",
        extra: baseHeaders,
      });
    } catch (e) {
      json(res, 500, { error: String(e?.message || e) });
    }
  });

  server.on("close", () => {
    db?.close();
    db = null;
  });

  server.on("listening", () => {
    log(`ETF 资金流向（本地版）→ http://localhost:${server.address().port}`);
    if (isStale()) refresh("启动");
  });

  return {
    server,
    listen: () => server.listen(port, host),
    close: (callback) => server.close(callback),
    refresh,
    get payloads() {
      return payloadsFallback();
    },
  };
}
