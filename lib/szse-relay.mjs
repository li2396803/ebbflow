// 仅在生产恢复显式配置时使用。原始文件和首页仍交由与直连相同的解析器核验。
import { fetchSzseHistoryMetadata } from "./sources.mjs";
import { fetchSzseReport } from "./szse-report.mjs";

const originPattern = /^https:\/\/ebbflow-watchdog\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/;
const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const failure = (code, status) => Object.assign(new Error("深交所中转未通过校验"), {
  code, details: { transport: "cloudflare", ...(status ? { status } : {}) },
});

export function createSzseRelay(env = process.env, request = globalThis.fetch, clock = Date.now) {
  const origin = env.EBBFLOW_RELAY_ORIGIN, token = env.EBBFLOW_RELAY_TOKEN;
  if (!origin && !token) return null;
  if (!originPattern.test(origin) || !/^[a-f0-9]{64}$/.test(token)) throw failure("RELAY_CONFIG");

  async function load(date, binary, options) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date) throw failure("INVALID_DATE");
    const url = origin + "/v1/szse/" + date + (binary ? "/report.xlsx" : "/metadata.json");
    const type = binary ? mime : "application/json";
    const max = binary ? 512 * 1024 : 256 * 1024;
    const deadline = clock() + options.budgetMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.budgetMs);
    let raw, captured;
    try {
      const response = await request(url, { method: "GET", redirect: "manual", signal: controller.signal,
        headers: { Authorization: "Bearer " + token, Accept: type } });
      if (response.status !== 200 || response.redirected || (response.url && response.url !== url)) {
        throw failure("RELAY_HTTP", response.status);
      }
      if (!response.body || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== type ||
          Number(response.headers.get("content-length")) > max) throw failure("RELAY_INVALID_BODY");
      captured = Date.parse(response.headers.get("x-ebbflow-captured-at"));
      if (!Number.isFinite(captured) || captured < Date.parse(date) + 25 * 3600000 ||
          captured > clock() + 30000 || captured < clock() - 330000) throw failure("RELAY_INVALID_TIME");
      const chunks = [];
      let length = 0;
      for await (const chunk of response.body) {
        length += chunk.byteLength;
        if (length > max) throw failure("RELAY_INVALID_BODY");
        chunks.push(chunk);
      }
      raw = Buffer.concat(chunks, length);
    } catch (error) {
      if (controller.signal.aborted) throw failure("BUDGET_EXCEEDED");
      if (error?.details?.transport === "cloudflare") throw error;
      throw failure("RELAY_NETWORK");
    } finally { clearTimeout(timer); controller.abort(); }

    const budgetMs = deadline - clock();
    if (budgetMs <= 0) throw failure("BUDGET_EXCEEDED");
    // 本地回放已验证来源的字节，JSON 解析器的重试不能产生第二次联网。
    const fetchImpl = async () => new Response(raw, { headers: { "Content-Type": type } });
    if (!binary) return fetchSzseHistoryMetadata(date, { ...options, budgetMs, fetchImpl });
    const result = await fetchSzseReport(date, { ...options, budgetMs, fetchImpl });
    return { ...result, fetchedAt: new Date(captured).toISOString(), transport: "cloudflare" };
  }
  return {
    fetchMetadata: (date, options) => load(date, false, options),
    fetchReport: (date, options) => load(date, true, options),
  };
}
