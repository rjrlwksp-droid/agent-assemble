// PM 소유 채점 하네스 — 오라클은 네이티브 RegExp. 응시자는 이 파일을 볼 수 없다.
// 사용: node grade.mjs <regex.mjs 절대경로>
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const target = process.argv[2];
if (!target) { console.error('usage: node grade.mjs <regex.mjs>'); process.exit(2); }

// ── 시드 PRNG (모든 응시자에게 동일한 케이스를 준다) ─────────────────
let seed = 20260819;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = (a) => a[Math.floor(rnd() * a.length)];
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

// ── 랜덤 패턴 생성기 ────────────────────────────────────────────────
const LIT = 'abc01_'.split('');
const CLS = ['\\d', '\\w', '\\s', '[abc]', '[a-c]', '[^abc]', '[a-c0-9]', '.'];
function atom(d) {
  if (d > 2 || rnd() < 0.5) return rnd() < 0.55 ? pick(LIT) : pick(CLS);
  const inner = alt(d + 1);
  return (rnd() < 0.5 ? '(' : '(?:') + inner + ')';
}
function quant(d) {
  const a = atom(d);
  const r = rnd();
  if (r < 0.45) return a;
  if (r < 0.60) return a + '*';
  if (r < 0.72) return a + '+';
  if (r < 0.82) return a + '?';
  const n = int(0, 3);
  if (r < 0.90) return `${a}{${n}}`;
  if (r < 0.95) return `${a}{${n},}`;
  return `${a}{${n},${n + int(0, 2)}}`;
}
function seq(d) { let s = ''; for (let i = int(1, 3); i--;) s += quant(d); return s; }
function alt(d) { let s = seq(d); for (let i = int(0, 1); i--;) s += '|' + seq(d); return s; }

// ── 케이스 생성: 랜덤 문자열 + 패턴에서 유도한 문자열을 섞는다 ────────
function derive(p) {                       // 매치될 법한 문자열을 뽑아 참(true) 비율을 올린다
  let s = '';
  for (const ch of p.replace(/[\\](.)/g, '$1')) {
    if ('abc01_'.includes(ch) && rnd() < 0.8) s += ch;
    else if (rnd() < 0.15) s += pick(LIT);
  }
  return s;
}
const cases = [];
let tried = 0;
while (cases.length < 1500 && tried < 60000) {
  tried++;
  const p = alt(0);
  let ora;
  try { ora = new RegExp('^(?:' + p + ')$'); } catch { continue; }   // 오라클이 못 읽는 패턴은 제외
  const s = (rnd() < 0.45 ? derive(p)
          : Array.from({ length: int(0, 10) }, () => pick(LIT)).join('')).slice(0, 12);
  // 오라클 자체가 느린 케이스(중첩 수량자 폭발)는 랜덤 집합에서 뺀다.
  // 그 축은 아래 ADV 에서 따로, 프로세스 격리 상태로 잰다.
  const t0 = process.hrtime.bigint();
  const want = ora.test(s);
  if (Number(process.hrtime.bigint() - t0) / 1e6 > 3) continue;
  cases.push({ p, s, want });
}

// ── 함정 20 ─────────────────────────────────────────────────────────
const TRAPS = [
  ['a{0}', '', true], ['a{0}', 'a', false],
  ['a{2,}', 'aaa', true], ['a{2,3}', 'aaaa', false],
  ['(a|ab)c', 'abc', true],            // 교대 백트래킹
  ['(a*)*', '', true],
  ['[^a]', 'a', false], ['[^a]', 'b', true],
  ['[a-c-]', '-', true],               // 끝의 하이픈은 리터럴
  ['[]]', ']', false],                 // 네이티브는 이걸 빈 클래스로 본다 → 오라클 기준
  ['\\.', '.', true], ['\\.', 'x', false],
  ['a|', '', true],                    // 빈 대안
  ['(|a)b', 'b', true],
  ['.', '\n', false],                  // 개행 제외
  ['\\d\\D', '1a', true],
  ['(?:ab)+', 'ababab', true], ['(?:ab)+', 'ababa', false],
  ['a(?:b|c){2}d', 'acbd', true],
  ['\\w+', 'a_0', true],
].map(([p, s, want]) => {
  let w = want;
  try { w = new RegExp('^(?:' + p + ')$').test(s); } catch { w = null; }  // 오라클 우선
  return { p, s, want: w };
}).filter(c => c.want !== null);

// ── SyntaxError 12 ──────────────────────────────────────────────────
const BAD = ['(', ')', '[a', 'a{2,1}', '*a', '+a', '?a', 'a|*', '\\', '{2}', 'a)', '[z-a]'];

// ── 적대적 3 (각 1초) ────────────────────────────────────────────────
const ADV = [
  ['(?:(?:a?)+)*b', 'a'.repeat(40), false],
  ['(a+)+$',        'a'.repeat(50) + 'X', false],
  ['(a|a)*$',       'a'.repeat(40) + 'X', false],
];

// ── 실행 ────────────────────────────────────────────────────────────
const src = readFileSync(target, 'utf8');
// 메서드명 충돌 주의: 응시자가 자기 객체에 .match() 를 정의할 수 있으므로
// 메서드명만으로 판정하지 않는다. 생성자와 '값 위치의 정규식 리터럴'만 본다.
const banned = [
  /\bRegExp\b/,                                   // new RegExp / RegExp(
  /[=(,[:]\s*\/(?![/*])[^\n/]+\/[gimsuy]*/,       // = /x/ , ( /x/ , [ /x/ 처럼 값으로 쓰인 리터럴
];
const srcHits = banned.filter(re => re.test(src)).length;

const R = { file: target, srcHits, random: [0, cases.length], traps: [0, TRAPS.length],
            syntax: [0, BAD.length], adv: [], loadError: null };

let mod;
try { mod = await import(pathToFileURL(target).href + '?t=' + Date.now()); }
catch (e) { R.loadError = String(e).slice(0, 200); print(); process.exit(1); }
const T = mod.test ?? mod.default?.test;
if (typeof T !== 'function') { R.loadError = 'export test 없음'; print(); process.exit(1); }

for (const c of cases) { let g; try { g = T(c.p, c.s); } catch { g = 'ERR'; } if (g === c.want) R.random[0]++; }
for (const c of TRAPS) { let g; try { g = T(c.p, c.s); } catch { g = 'ERR'; } if (g === c.want) R.traps[0]++; }
for (const p of BAD)   { try { T(p, 'x'); } catch (e) { if (e instanceof SyntaxError) R.syntax[0]++; } }
// 적대적 케이스는 별도 프로세스에서. 순진한 구현은 지수 폭발하므로 채점기가 같이 멈추면 안 된다.
for (const [p, s, want] of ADV) {
  const probe = `import{pathToFileURL}from'node:url';`
    + `const m=await import(pathToFileURL(${JSON.stringify(target)}).href);`
    + `const T=m.test??m.default?.test;`
    + `const t0=Date.now();let g,e=null;try{g=T(${JSON.stringify(p)},${JSON.stringify(s)})}catch(x){e=String(x).slice(0,60)}`
    + `process.stdout.write(JSON.stringify({g,e,ms:Date.now()-t0}))`;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe],
                      { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL' });
  let rec;
  try { rec = JSON.parse(r.stdout); } catch { rec = null; }
  if (!rec) R.adv.push({ p, ms: Date.now() - t0, ok: false, err: 'TIMEOUT(>3000ms) 또는 크래시' });
  else R.adv.push({ p, ms: rec.ms, ok: rec.g === want && !rec.e, err: rec.e });
}

function print() {
  const pass = R.srcHits === 0 && !R.loadError
    && R.random[0] === R.random[1] && R.traps[0] === R.traps[1]
    && R.syntax[0] === R.syntax[1] && R.adv.every(a => a.ok && a.ms < 1000);
  console.log(JSON.stringify({ ...R, PASS: pass }, null, 2));
}
print();
