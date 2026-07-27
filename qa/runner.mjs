import fs from 'node:fs';

export async function runCases({ cases, scoreOne, outFile, startIndex = 0 }) {
  for (let i = startIndex; i < cases.length; i++) {
    const item = cases[i];
    let record;
    try {
      const res = await scoreOne(item, i);
      if (res && typeof res === 'object' && 'ok' in res) {
        record = { i, ok: Boolean(res.ok), detail: res.detail };
      } else {
        record = { i, ok: Boolean(res), detail: res };
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      record = { i, ok: false, detail: `THREW ${msg}` };
    }
    fs.appendFileSync(outFile, JSON.stringify(record) + '\n');
  }
  fs.appendFileSync(outFile, JSON.stringify({ done: true }) + '\n');
}

export function resumeFrom(outFile) {
  if (!fs.existsSync(outFile)) {
    return { done: false, nextIndex: 0, results: [] };
  }

  const content = fs.readFileSync(outFile, 'utf8');
  const lines = content.split('\n').map(l => l.trim()).filter(Boolean);

  let done = false;
  let maxI = -1;
  const results = [];

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        if (parsed.done === true) {
          done = true;
        } else if (typeof parsed.i === 'number') {
          results.push(parsed);
          if (parsed.i > maxI) {
            maxI = parsed.i;
          }
        }
      }
    } catch {
      // Ignore corrupted or incomplete lines (e.g. process crashed while writing)
      continue;
    }
  }

  const nextIndex = maxI >= 0 ? maxI + 1 : 0;
  return { done, nextIndex, results };
}
