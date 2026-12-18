// A time-limited, independent measurement at the production runner.
// No access to the DB, no trading API key and no permission to publish.
import { readFileSync, writeFileSync } from "node:fs";
import { isMain } from "../../lib/cli.mjs";
import { plan, sample } from "./worker.mjs";

export async function observe(state, clock = Date.now, request = fetch) {
  const now = clock(), local = new Date(now + 28800000).toISOString();
  if (local < "2026-12-18T15" || local >= "2026-12-23T12") return null;
  // Actions schedules are best effort. Classify using actual start, not cron.
  const slot = plan(Math.floor(now / 3600000) * 3600000);
  if (!slot || state.until > now) return null;
  const target = slot.target;
  // One production-style reconnect only if the first connection failed
  // before an HTTP response. Preserve the same URL, identity and deadline.
  let connectionError, retried = false;
  const read = async (url, init) => {
    try { return await request(url, init); }
    catch (e) {
      const code = e?.cause?.code ?? e?.code;
      connectionError = ["ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "EAI_AGAIN",
        "ENETUNREACH", "ECONNREFUSED", "UND_ERR_SOCKET"].includes(code) ? code : "other";
      if (e?.response || e?.status || e?.cause?.status || init.signal.aborted ||
          !["ECONNRESET", "UND_ERR_SOCKET"].includes(connectionError) || clock() - now > 25000) throw e;
      await new Promise(resolve => setTimeout(resolve, 600));
      if (init.signal.aborted) throw e;
      retried = true;
      return request(url, init);
    }
  };
  const sse = await sample("sse", target, { clock, request: read });
  if (connectionError) Object.assign(sse, { connectionError, retried });
  const blocked = [401,403,429].includes(sse.status);
  const interval = blocked ? 1440 : sse.state === "seen" ? 60 : 5;
  state.until = Math.max(clock() + interval * 60000, sse.retryAt || 0);
  const row = { target, at: new Date(now).toISOString(), mode: "github", sse };
  return row;
}

if (isMain(import.meta.url)) {
  const file = ".sse-observation-state.json";
  let state = {};
  try { state = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  const row = await observe(state);
  if (row) {
    console.log("SSE_OBSERVATION", JSON.stringify(row));
    writeFileSync(file, JSON.stringify(state));
  } else console.log("Outside pilot, recently checked or cooling down");
}
