// Prints the total coverage as a Markdown table, for the GitHub Actions job summary.
// Usage: node scripts/coverage-summary.mjs >> "$GITHUB_STEP_SUMMARY"
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? "coverage/coverage-summary.json";
const { total } = JSON.parse(readFileSync(file, "utf8"));
const row = (key) => `| ${key} | ${total[key].pct}% | ${total[key].covered} / ${total[key].total} |`;

console.log(
  ["## Coverage", "", "| Metric | Covered | Count |", "|---|---|---|",
    row("statements"), row("branches"), row("functions"), row("lines")].join("\n")
);
