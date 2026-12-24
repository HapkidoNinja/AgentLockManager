/// <reference types="node" />
// What each test expected and what PostgreSQL did, for every check: a table on the console, in postgres-results/ and on the
// CI run's summary page. A check is written down before it is asserted, so a failure shows what happened instead.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DIR = "postgres-results";

export interface Check {
  /** The test's id in docs/guarantees.md. */
  id: string;
  what: string;
  expected: unknown;
  actual: unknown;
  ok: boolean;
}

export const writeCheck = (c: Check): void => appendFileSync(join(DIR, `${process.pid}.jsonl`), `${JSON.stringify(c)}\n`);

export function setup(): () => void {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR);
  return () => {
    const checks = readdirSync(DIR).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readFileSync(join(DIR, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Check));
    checks.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    const cell = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v)).replaceAll("|", "\\|").replaceAll("\n", " ");
    const table = ["| Guarantee | Check | Expected | Actual | |", "|---|---|---|---|---|", ...checks.map((c) => `| ${c.id} | ${cell(c.what)} | ${cell(c.expected)} | ${cell(c.actual)} | ${c.ok ? "ok" : "**FAILED**"} |`)];
    const text = `## PostgreSQL enforcement: ${checks.filter((c) => c.ok).length} of ${checks.length} checks as expected\n\n${table.join("\n")}\n`;
    writeFileSync(join(DIR, "results.md"), text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
    console.log(`\n${text}`);
  };
}
