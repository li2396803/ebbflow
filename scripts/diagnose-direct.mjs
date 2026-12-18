// Protocol only. One empty request to the public Tushare API base. No credentials or API method.
import net from "node:net";
net.setDefaultAutoSelectFamilyAttemptTimeout(3500);
const start = Date.now();
const result = {};
try {
  const r = await fetch("https://api.tushare.pro/", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    redirect: "manual", signal: AbortSignal.timeout(12000)
  });
  result.status = r.status;
  if (r.status === 200) {
    const response = await r.json();
    result.code = Number(response?.code);
    result.hasData = response?.data != null;
    result.errorEnvelope = typeof response?.msg === "string" && !!response?.msg && Number.isFinite(result.code) && result.code !== 0;
    result.messageType = /token|令牌|权限|授权/i.test(response?.msg) ? "credentials-required" :
      /api|参数|接口/i.test(response?.msg) ? "missing-parameters" : "other";
  } else {
    await r.body?.cancel();
  }
} catch (e) {
  result.error = e.cause?.code ?? e.code ?? e.name;
  result.codes = e.cause?.errors?.map(e => e.code);
}
result.ms = Date.now() - start;
console.log("EVIDENCE", JSON.stringify(result));
