/* ==========================================================================
   Ebbflow service worker
   --------------------------------------------------------------------------
   构建期由 vite 插件注入版本号与预缓存清单（见 vite.config.mjs 的 ebbflow-sw）。
   策略：
   · 导航请求：network-first，离线回落到缓存的 index.html（应用壳）
   · data/**\/*.json：清单联网优先，按摘要复用分片，断网时只回落到同版
   · 交易日日快照：network-first（同日规模补齐后可能更新），断网回落
   · assets/*：cache-first（文件名带内容哈希）
   ========================================================================== */
const BUILD = "7d7b2d6b24eb";
const PRECACHE = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "assets/echarts-DrBIkJIO.js",
  "assets/favicon-32-ZsoecZyu.png",
  "assets/favicon-DC2ug5o6.svg",
  "assets/icon-192.png",
  "assets/icon-512.png",
  "assets/icon-maskable-512.png",
  "assets/index-6PIxc9dE.js",
  "assets/parse-worker-Cf78Uxl7.js",
  "assets/style-D5IEBWbE.css",
  "assets/vendor-echarts-Bk0i78WL.js"
];

const SHELL_CACHE = `ebbflow-shell-${BUILD}`;
const DATA_CACHE = "ebbflow-data-verified-v1";
const ARCHIVE_CACHE = `ebbflow-archive-${BUILD}`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // 单个资源失败不阻断整次安装
      await Promise.all(
        PRECACHE.map((url) =>
          // 不强制 reload：允许复用页面已下载的 HTTP 缓存，避免安装期重复占带宽
          cache.add(new Request(url)).catch(() => {})
        )
      );
    })()
  );
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, DATA_CACHE, ARCHIVE_CACHE]);
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith("ebbflow-") && !keep.has(k)).map((k) => caches.delete(k)));
      // 不用 clients.claim() 静默接管：由页面在用户确认刷新后（SKIP_WAITING）再接管
    })()
  );
});

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
  return res;
}

// 同一个日快照 URL 可能在净值补齐后更新。HTTP 404/410 是权威结果，不伪装为离线。
async function revalidateArchive(req) {
  const cache = await caches.open(ARCHIVE_CACHE).catch(() => null);
  let res;
  try {
    res = await fetch(req, { cache: "no-cache" });
  } catch {
    const hit = await cache?.match(req).catch(() => null);
    if (!hit) return Response.error();
    const headers = new Headers(hit.headers);
    headers.set("X-Ebbflow-Cache", "offline");
    return new Response(hit.body, { headers });
  }
  if (cache) {
    try {
      if (res.status === 404 || res.status === 410) {
        await cache.delete(req);
      } else if (res.ok && /json/i.test(res.headers.get("content-type") || "")) {
        await res.clone().json();
        await cache.put(req, res.clone());
      }
    } catch { /* 缓存不可用不影响网络结果 */ }
  }
  return res;
}

// meta 只在网络不可用时回落到同一口径的缓存。内容哈希不同的分片绝不混用。
// fresh 参数只用于绕过旧 SW 与 HTTP 缓存，不作为永久存储键。
async function publishedData(req, url) {
  const digest = url.searchParams.get("v");
  const versioned = /^[0-9a-f]{64}$/.test(digest || "");
  const key = url.origin + url.pathname + (versioned ? "?v=" + digest : "");
  const cache = await caches.open(DATA_CACHE).catch(() => null);
  const match = () => cache?.match(key).catch(() => null);
  if (versioned && !url.searchParams.has("fresh")) {
    const hit = await match();
    if (hit) return hit;
  }
  let res;
  try {
    res = await fetch(req, { cache: "no-store" });
  } catch {
    const hit = await match();
    if (!hit) return Response.error();
    const headers = new Headers(hit.headers);
    headers.set("X-Ebbflow-Cache", "offline");
    return new Response(hit.body, { headers });
  }
  if (!cache || !res.ok || !/json/i.test(res.headers.get("content-type") || "")) return res;
  try {
    if (versioned) {
      const hash = await crypto.subtle.digest("SHA-256", await res.clone().arrayBuffer());
      if (Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("") !== digest) return res;
    } else {
      await res.clone().json();
    }
    await cache.put(key, res.clone());
    if (versioned) {
      // 保留最近两份以便旧标签页跨版本使用，不无限累积历史分片。
      const versions = await cache.keys(key, { ignoreSearch: true });
      await Promise.all(versions.slice(0, -2).map(old => cache.delete(old)));
    }
  } catch { /* 缓存写失败不妨碍正常联网使用 */ }
  return res;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // 应用壳：新的优先，离线时回落到缓存
  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(req, { cache: "no-cache" });
          if (fresh.ok && /html/i.test(fresh.headers.get("content-type") || "")) {
            const cache = await caches.open(SHELL_CACHE).catch(() => null);
            await cache?.put("./index.html", fresh.clone()).catch(() => {});
          }
          return fresh;
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          return (
            (await cache.match("./index.html")) ||
            (await cache.match(req)) ||
            (await cache.match("./")) ||
            Response.error()
          );
        }
      })()
    );
    return;
  }

  const path = url.pathname;
  // Preview timestamps must always come from the live feed.
  if (path.endsWith("/data/preview.json")) return;
  if (/\/data\/(?:legacy\/)?archive\/\d{4}-\d{2}-\d{2}\.json$/.test(path)) {
    event.respondWith(revalidateArchive(req));
    return;
  }
  if (/\/data\//.test(path) && /\.json$/.test(path)) {
    if (!url.searchParams.has("check")) event.respondWith(publishedData(req, url));
    return;
  }
  if (/\/assets\//.test(path)) {
    event.respondWith(cacheFirst(req, SHELL_CACHE));
    return;
  }
  if (/manifest\.webmanifest$/.test(path)) {
    event.respondWith(cacheFirst(req, SHELL_CACHE));
  }
});
