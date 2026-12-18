// 同一官方 URL 的一次 IPv4 curl 对照，仅在 Node 连接失败后运行，不参与生产入库。
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { szseReportUrl, parseSzseReport } from "../lib/szse-report.mjs";
import { sourceDiagnostic } from "../lib/sources.mjs";

const exec = promisify(execFile);
const dir = path.resolve(".run/szse-probe");
let previous;
try { previous = JSON.parse(await fs.readFile(path.join(dir, "result.json"), "utf8")); }
catch { console.log("No Node diagnostic available; no additional request."); process.exit(0); }
if (previous.error?.code !== "NETWORK_ERROR") {
  console.log("No connection failure to compare; no additional request.");
  process.exit(0);
}
const date = previous.requestedDate;
const endpointUrl = szseReportUrl(date);
const file = path.join(dir, "curl-body.bin");
const result = {
  at: new Date().toISOString(), transport: "curl-ipv4-http1.1", requestedDate: date,
  endpointUrl, status: "error", node: process.version, undici: process.versions.undici,
  proxyEnvironmentPresent: Object.fromEntries(["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy", "NODE_USE_ENV_PROXY"].map((key) => [key, Boolean(process.env[key])])),
};
try {
  const version = await exec("curl", ["--version"], { timeout: 3000, maxBuffer: 8192 });
  result.curl = version.stdout.split("\n")[0];
  let stdout;
  try {
    const call = await exec("curl", [
      "--ipv4", "--http1.1", "--connect-timeout", "10", "--max-time", "15", "--retry", "0",
      "--silent", "--show-error", "--max-filesize", "10485760",
      "--user-agent", "Ebbflow-source-diagnostic/1.0",
      "--referer", "https://www.szse.cn/market/fund/volume/etf/index.html",
      "--header", "Accept: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "--dump-header", path.join(dir, "curl-headers.txt"),
      "--output", file, "--write-out", "%{json}", endpointUrl,
    ], { timeout: 18000, maxBuffer: 32768 });
    stdout = call.stdout;
    result.exitCode = 0;
  } catch (error) {
    stdout = error.stdout || "{}";
    result.exitCode = error.code;
    result.error = { code: "CURL_CONNECTION_ERROR", message: "curl did not complete the official request" };
  }
  const transport = JSON.parse(stdout || "{}");
  result.connection = Object.fromEntries([
    "http_code", "http_version", "remote_ip", "size_download", "content_type", "ssl_verify_result",
    "time_namelookup", "time_connect", "time_appconnect", "time_starttransfer", "time_total",
  ].map((key) => [key, transport[key] ?? null]));
  if (Object.entries(result.proxyEnvironmentPresent).some(([key, present]) => key !== "NODE_USE_ENV_PROXY" && present)) {
    result.connection.remote_ip = "[redacted]";
  }
  if (result.exitCode === 0 && transport.http_code === 200 &&
      String(transport.content_type).split(";")[0].trim().toLowerCase() === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") {
    const report = await parseSzseReport(await fs.readFile(file), { date });
    result.status = "ok";
    result.count = report.count;
    result.rawSha256 = report.rawSha256;
    result.unit = report.unit;
  } else if (!result.error) {
    result.error = { code: "HTTP_OR_CONTENT_TYPE_ERROR", status: transport.http_code ?? null };
  }
} catch (error) {
  result.error = error?.details ? sourceDiagnostic(error) : { code: error?.code || "TRANSPORT_DIAGNOSTIC_ERROR" };
}
await fs.writeFile(path.join(dir, "transport.json"), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.status === "ok" ? 0 : 1;
