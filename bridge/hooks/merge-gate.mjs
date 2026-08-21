#!/usr/bin/env node
// DIRECT-EDIT-OK: PM-owned guardrail at the irreversible side-effect site.
//
// merge-gate.mjs — PreToolUse 가드레일
//
// 왜 이 자리인가: 이 하네스에서 되돌릴 수 없는 부작용은 "PM이 코드를 몇 줄 썼나"가 아니라
//   ① 코더 worktree를 본 레포에 머지하는 것  ② worktree를 제거하는 것 이다.
// 앞선 route-guard는 위치는 맞았으나 저작량을 셌고, 5주간 실제 차단 0회에 잔소리 38회였다.
//
// 실제 사고 기록 (memory: agent-assemble-aa, 2026-07-21):
//   "aa_delegate 결과는 워크트리에 미커밋 상태로만 존재한다. 반환된 branch는 여전히
//    base를 가리키므로 git merge는 'Already up to date'가 되고, 그 상태에서
//    worktree remove --force 를 하면 작업물이 소멸한다."
//
// 검사 둘:
//   A. `git worktree remove <path>` → 그 worktree에 미커밋 변경이 있으면 DENY
//   B. `git merge <aa/...>`         → HEAD 대비 커밋이 0개면 DENY (조용한 no-op 방지)
//
// 탈출구: 해당 서브커맨드에 `# DISCARD-OK` 주석. 단순 부분문자열이 아니라 주석 형태만
//   허용한다 — 변수값(`REASON="DISCARD-OK"`)에 우연히 들어가도 통과하면 안 되기 때문.
//
// 복수 명령: `&&` `||` `;` `|` 개행으로 먼저 쪼개고 **서브커맨드마다 독립 검사**한다.
//   안 쪼개면 `-C`/`merge` 인덱스가 남의 서브커맨드 것을 집어 오탐·누락이 동시에 난다.
//
// 2026-07-28 외부 QA 리뷰(Sonnet 4.6) 판정 WARNING → 지적 6건 반영본. PM 독립 프로브 16/16.
// Paths containing spaces must be quoted; backslash-escaped spaces are unsupported.
// SAFETY: every error exits 0 (fail-open), so this hook never blocks a session itself.
// 끄기: MERGE_GATE_OFF=1

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseJson, readStdinSync } from "./lib/stdin.mjs";

if (process.env.MERGE_GATE_OFF === "1") process.exit(0);

const pass = () => process.exit(0);
const deny = (reason) => {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
};

const git = (args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 }).trim();

function tokenize(cmd) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

// Split shell command lists without treating separators inside quotes as boundaries.
function splitCommands(cmd) {
  const parts = [];
  let start = 0, quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    const two = cmd.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      parts.push(cmd.slice(start, i).trim()); start = i + 2; i++; continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      parts.push(cmd.slice(start, i).trim()); start = i + 1;
    }
  }
  parts.push(cmd.slice(start).trim());
  return parts.filter(Boolean);
}

function checkWorktree(command, tokens) {
  const i = tokens.findIndex((x, k) => x === "remove" && tokens[k - 1] === "worktree");
  if (i < 0) return;
  if (/(?:^|\s)#\s*DISCARD-OK\b/.test(command)) return;

  const wt = tokens.slice(i + 1).find((x) => !x.startsWith("-"));
  if (!wt) return;
  const wtAbs = resolve(wt);

  let dirty;
  try { dirty = git(["-C", wtAbs, "status", "--porcelain"]); }
  catch { return; }
  if (!dirty) return;

  const files = dirty.split("\n").slice(0, 8).join("\n  ");
  deny(
    `[merge-gate] worktree has uncommitted changes; removing it would discard work.\n` +
    `  worktree: ${wt}\n  ${files}\n` +
    `Commit or merge the work first. To intentionally discard this work, append: # DISCARD-OK`
  );
}

function checkMerge(command, tokens) {
  const mi = tokens.indexOf("merge");
  if (mi < 0) return;
  if (/(?:^|\s)#\s*DISCARD-OK\b/.test(command)) return;

  const branch = tokens.slice(mi + 1).find((x) => !x.startsWith("-"));
  if (!branch || !branch.startsWith("aa/")) return;
  const ci = tokens.lastIndexOf("-C");
  const repo = ci >= 0 && tokens[ci + 1] ? tokens[ci + 1] : ".";

  let ahead;
  try { ahead = Number(git(["-C", repo, "rev-list", "--count", `HEAD..${branch}`, "--"])); }
  catch { return; }
  if (ahead !== 0) return;

  deny(
    `[merge-gate] branch ${branch} has 0 commits ahead of HEAD; this merge is a no-op.\n` +
    `Commit the worktree first, then merge. To intentionally bypass, append: # DISCARD-OK`
  );
}

function globToRegex(globPattern) {
  let pat = globPattern;
  let regexStr = "^";
  let i = 0;
  while (i < pat.length) {
    if (pat.slice(i, i + 3) === "/**") {
      regexStr += "(?:/.*)?";
      i += 3;
    } else if (pat.slice(i, i + 2) === "**") {
      regexStr += ".*";
      i += 2;
    } else if (pat[i] === "*") {
      regexStr += "[^/]*";
      i++;
    } else if (pat[i] === "?") {
      regexStr += "[^/]";
      i++;
    } else if (/[.+^${}()|[\]\\]/.test(pat[i])) {
      regexStr += "\\" + pat[i];
      i++;
    } else {
      regexStr += pat[i];
      i++;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr);
}

function checkProtectedPaths(command, tokens) {
  if (process.env.PROTECTED_PATHS_OFF === "1") return;

  const mi = tokens.indexOf("merge");
  if (mi < 0) return;

  const branch = tokens.slice(mi + 1).find((x) => !x.startsWith("-"));
  if (!branch) return;

  const ci = tokens.lastIndexOf("-C");
  const repo = ci >= 0 && tokens[ci + 1] ? tokens[ci + 1] : ".";

  let diffOutput;
  try {
    diffOutput = git(["-C", repo, "diff", "--name-only", `HEAD..${branch}`]);
  } catch {
    return;
  }
  if (!diffOutput) return;

  let manifest;
  try {
    const manifestPath = resolve(repo, "bridge/manifests/protected-paths.json");
    manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  } catch {
    try {
      const fallbackPath = resolve(dirname(fileURLToPath(import.meta.url)), "../manifests/protected-paths.json");
      manifest = JSON.parse(readFileSync(fallbackPath, "utf-8"));
    } catch {
      return;
    }
  }

  if (!manifest || !Array.isArray(manifest.protected)) return;

  const files = diffOutput.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const violations = [];

  for (const file of files) {
    const normFile = file.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    for (const pat of manifest.protected) {
      if (globToRegex(pat).test(normFile)) {
        const reason = (manifest.reason && manifest.reason[pat]) || "보호 경로 변경";
        violations.push({ file: normFile, pattern: pat, reason });
        break;
      }
    }
  }

  if (violations.length > 0) {
    const details = violations
      .map((v) => `  ${v.file} (pattern: ${v.pattern}, reason: ${v.reason})`)
      .join("\n");
    deny(
      `[merge-gate] branch ${branch} modifies protected path(s) (hard gate #1: protected path modification):\n` +
      `${details}\n` +
      `Merging this branch is blocked.`
    );
  }
}

function main() {
  let input;
  try { input = parseJson(readStdinSync(0)); } catch { return pass(); }
  const tool = input.tool_name || "";
  if (tool !== "Bash" && tool !== "PowerShell") return pass();

  const cmd = (input.tool_input && input.tool_input.command) || "";
  if (!/\bgit\b/.test(cmd)) return pass();
  for (const command of splitCommands(cmd)) {
    if (!/\bgit\b/.test(command)) continue;
    const tokens = tokenize(command);
    checkWorktree(command, tokens);
    checkMerge(command, tokens);
    checkProtectedPaths(command, tokens);
  }
  return pass();
}

try { main(); } catch { process.exit(0); }

