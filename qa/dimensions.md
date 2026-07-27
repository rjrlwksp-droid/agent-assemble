# qa/dimensions.mjs — Design Notes

## compareToOracle

Runs a candidate function against an oracle on every test case and compares
normalised outputs as strings. If the candidate throws, that case is marked as a
failure (with the oracle's output as the expected value) while scoring continues
for the remaining cases. This makes it possible to detect partial regressions
without one bad case hiding the rest. Failures are capped at 50 to keep reports
readable when a change breaks many cases at once.

**Why the undefined sentinel?**  
`JSON.stringify` silently coerces `undefined` to `null` inside arrays
(`[undefined]` → `[null]`), so a plain stringify cannot distinguish `[undefined]`
from `[null]`, and certainly not from `[""]`. A unique sentinel string
(`\u0000__undefined__\u0000`) is substituted for every `undefined` leaf—
including those nested arbitrarily deep inside objects—before stringification.
This ensures `[undefined]` and `[""]` always produce different normalised strings,
preventing false-pass verdicts that would otherwise silently mask real bugs.

---

## checkTraps

Identical mechanics to `compareToOracle`, but each test item carries a `name`
instead of a numeric index, making failure reports immediately human-readable in
output logs. Intended for named edge-case scenarios (boundary values, malformed
inputs, adversarial inputs) rather than large parametric case arrays.

---

## scanForbidden

Scans source code line-by-line for forbidden patterns (e.g. `eval`, `document.write`).
Lines whose content—after stripping leading whitespace—begins with `//` are treated
as comments and skipped entirely, so that documentation or disabled code does not
trigger false positives.

**Why the /g and /y lastIndex fix matters?**  
`RegExp.prototype.test()` is stateful when the `/g` (global) or `/y` (sticky) flag
is set: after a successful match, the engine advances `lastIndex` to the position
just past the match. On the next call with a *different* string (the next line),
the engine starts searching from that advanced position rather than from 0, causing
it to skip over matches that appear before that position. The result is that the
second, third, … occurrences of a forbidden token across multiple lines are silently
missed—giving the false impression that the code is clean. This is worse than having
no scanner at all: developers trust the tool and ship code with genuine violations.
`scanForbidden` resets `lastIndex` to 0 before every `test()` call on stateful
patterns, and resets it again to 0 before returning so the caller's RegExp object
is never contaminated.

---

## timeBounded

Wraps a synchronous or asynchronous function and measures its wall-clock duration
via `performance.now()`. Returns `ok: true` only when the function neither threw
nor exceeded `limitMs`, making it suitable as a lightweight regression gate that
catches both correctness failures and performance regressions in a single call.
The `threw` field captures the error message (or `null`) so callers can distinguish
"too slow" from "crashed".
