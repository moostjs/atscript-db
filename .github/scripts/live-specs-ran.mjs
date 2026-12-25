// The live specs skip themselves when their server does not answer. Here the server is part of the
// job, so a live spec without a single passed test fails it.
//   node live-specs-ran.mjs <vitest json report> [spec that may skip]...
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const [report, ...maySkip] = process.argv.slice(2);
const skipped = [];
const idle = [];
for (const { name, assertionResults } of JSON.parse(readFileSync(report, "utf8")).testResults) {
  const file = basename(name);
  for (const { status, fullName } of assertionResults) {
    if (status !== "passed" && status !== "failed") skipped.push(`${file}: ${fullName}`);
  }
  const ran = assertionResults.some(({ status }) => status === "passed" || status === "failed");
  if (!ran && file.includes(".live.") && !maySkip.includes(file)) idle.push(file);
}
console.log(`${skipped.length} skipped tests`);
for (const line of skipped) console.log(`  ${line}`);
if (idle.length > 0) {
  console.error(`Live specs that did not run:\n  ${idle.join("\n  ")}`);
  process.exit(1);
}
