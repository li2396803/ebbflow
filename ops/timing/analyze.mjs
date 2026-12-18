// Accept one array of KV JSON values. Never log the attachment or send it to a server.
import { readJsonFile } from "../../lib/cli.mjs";
import { formatReport } from "./report.mjs";
import { verifyBooks } from "./verify-book.mjs";

const values = readJsonFile(0);
if (!Array.isArray(values)) throw Error("expected array");
const books = values.filter(v => v && Object.hasOwn(v, "base64"));
const observations = values.filter(v => v?.scheduled || v?.mode === "github" || v?.mode === "manual");
const verified = await verifyBooks(books);
const returned = new Set(verified.map(v => v.target + "/" + v.at));
const pending = observations.filter(v => v.attachment?.key && !returned.has(v.target + "/" + v.attachment.at));
const failures = {};
for (const { book } of verified) {
  if (book.state === "error") failures[book.code] = (failures[book.code] || 0) + 1;
}
console.log("附件", books.length, "仍缺附件", pending.length, "异常", failures);
console.log(formatReport([...observations, ...verified]));
if (pending.length) process.exitCode = 1;
