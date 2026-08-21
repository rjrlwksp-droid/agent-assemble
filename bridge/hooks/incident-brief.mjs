#!/usr/bin/env node
import { readStdinAsync, parseJson } from "./lib/stdin.mjs";

if (process.env.INCIDENTS_OFF !== '1') {
  try {
    const input = await readStdinAsync();
    parseJson(input);
    const { brief } = await import('../incidents/ledger.mjs');
    process.stdout.write(await brief());
  } catch {
    // SessionStart hooks must never prevent a session from starting.
  }
}
