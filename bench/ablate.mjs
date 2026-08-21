#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GATES, RESULT_DIR, runAll } from "./run.mjs";

function record(name, offEnv, disabled) {
  const summary = runAll(disabled);
  return { gate: name, off_env: offEnv || "NO_OFF_SWITCH", caught: summary.caught, denom: summary.denom, pct: summary.pct };
}

function main() {
  const rows = GATES.map((gate) => record(gate.name, gate.offEnv, new Set(gate.offEnv ? [gate.offEnv] : [])));
  rows.push(record("ALL_OFF", "ALL_AVAILABLE_OFF", new Set(GATES.map((gate) => gate.offEnv).filter(Boolean))));
  console.log("GATE               OFF_ENV                 CAUGHT");
  for (const row of rows) console.log(`${row.gate.padEnd(18)} ${row.off_env.padEnd(23)} ${row.caught} / ${row.denom} (${row.pct.toFixed(1)}%)`);
  mkdirSync(RESULT_DIR, { recursive: true });
  writeFileSync(join(RESULT_DIR, "ablation.json"), `${JSON.stringify({ generated_at: new Date().toISOString(), rows }, null, 2)}\n`, "utf8");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
