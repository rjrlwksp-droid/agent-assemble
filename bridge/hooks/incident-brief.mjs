#!/usr/bin/env node

async function readStdin() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

if (process.env.INCIDENTS_OFF !== '1') {
  try {
    const input = await readStdin();
    JSON.parse(input);
    const { brief } = await import('../incidents/ledger.mjs');
    process.stdout.write(await brief());
  } catch {
    // SessionStart hooks must never prevent a session from starting.
  }
}
