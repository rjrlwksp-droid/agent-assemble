#!/usr/bin/env node
// DIRECT-EDIT-OK: PM-owned guardrail at the frozen/readonly boundary.
//
// frozen-guard.mjs — PreToolUse 가드레일
//
// 목적:
//   G1: 코더가 frozen/readonly 경로(예: bridge/fanout.schema.json, 매니페스트 선언 파일)를 임의 수정하는 것 방지
//   G2: 코더가 worktree를 벗어나 메인 레포나 원본 스킬 경로에 직접 복사/쓰기하는 것 방지
//
// 검사 항목:
//   (a) git merge <branch> -> diff에 frozen/readonly 파일 포함 시 DENY
//   (b) cp / copy / Copy-Item / mv / move / Move-Item / rsync 등의 대상(dest)이 frozen/readonly 경로면 DENY
//   (c) > / >> / 1> / 2> 등의 셸 리다이렉션 대상이 frozen/readonly 경로면 DENY
//   (d) sed -i / tee / Out-File / Set-Content / Add-Content 대상이 frozen/readonly 경로면 DENY
//
// 탈출구: 서브커맨드에 `# FROZEN-OK` 주석 또는 환경변수 `FROZEN_GUARD_OFF=1`
// SAFETY: 모든 예외는 exit 0 (fail-open)

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseJson, readStdinSync } from "./lib/stdin.mjs";

if (process.env.FROZEN_GUARD_OFF === "1") process.exit(0);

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

const git = (args, cwd = process.cwd()) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 }).trim();

function findAaRoot() {
  if (process.env.AA_REPO_ROOT) return normalizePath(resolve(process.env.AA_REPO_ROOT));

  const hookRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  try {
    const commonDir = execFileSync(
      "git",
      ["-C", hookRepoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }
    ).trim();
    return normalizePath(resolve(commonDir, ".."));
  } catch {
    return normalizePath(hookRepoRoot);
  }
}

const aaRootAbs = findAaRoot();

function normalizePath(p) {
  if (!p) return "";
  let n = p.replace(/\\/g, "/");
  n = n.replace(/^([a-zA-Z]):/, (_, d) => d.toLowerCase() + ":");
  n = n.replace(/\/+$/, "");
  return n.toLowerCase();
}

function globToRegex(globPattern) {
  let pat = globPattern
    .replace(/\{[^}]+\}/g, "*")
    .replace(/\bRUN_DIR\b/g, "*")
    .replace(/\bINPUT_DIR\b/g, "*")
    .replace(/\bOUTPUT_DIR\b/g, "*");

  let regexStr = "^";
  let i = 0;
  while (i < pat.length) {
    const ch = pat[i];
    if (pat.slice(i, i + 3) === "/**") {
      regexStr += "(?:/.*)?";
      i += 3;
    } else if (pat.slice(i, i + 2) === "**") {
      regexStr += ".*";
      i += 2;
    } else if (ch === "*") {
      regexStr += "[^/]*";
      i++;
    } else if (ch === "?") {
      regexStr += "[^/]";
      i++;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += "\\" + ch;
      i++;
    } else {
      regexStr += ch;
      i++;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr, "i");
}

function checkMatch(targetPath, rule, cwd = process.cwd()) {
  if (!targetPath) return false;
  const targetAbs = normalizePath(resolve(cwd, targetPath));
  const patNorm = normalizePath(rule.pattern);

  // 1. Direct absolute pattern match (e.g. C:/Users/.../models/**)
  if (/^[a-zA-Z]:\//.test(patNorm) || patNorm.startsWith("/")) {
    const patAbs = normalizePath(resolve(rule.pattern));
    if (globToRegex(patAbs).test(targetAbs)) return true;
    return false;
  }

  // 2. Relative patterns apply only within the manifest's declared scope.
  //    Fallback order: skill_root -> cwd_repo -> this guard's AA repo root.
  const scopeRoot = rule.skillRoot || rule.cwdRepo || aaRootAbs;
  const scopeRootAbs = normalizePath(resolve(scopeRoot));
  const isInScope = targetAbs === scopeRootAbs || targetAbs.startsWith(scopeRootAbs + "/");
  if (!isInScope) return false;

  const fullPatAbs = normalizePath(join(scopeRootAbs, patNorm));
  if (globToRegex(fullPatAbs).test(targetAbs)) return true;

  const relToScope = targetAbs === scopeRootAbs ? "" : targetAbs.slice(scopeRootAbs.length + 1);
  if (globToRegex(patNorm).test(relToScope)) return true;

  // 3. Basename fallback for plain filenames, still constrained to scope.
  if (!patNorm.includes("/") && !patNorm.includes("*") && normalizePath(basename(targetAbs)) === patNorm) {
    return true;
  }

  return false;
}

function loadRules() {
  const rules = [];

  // Builtin protections against tampering schema and manifests (G1 prevention)
  rules.push({
    manifest: "builtin (fanout.schema.json)",
    field: "frozen",
    pattern: "bridge/fanout.schema.json",
    skillRoot: aaRootAbs,
  });
  rules.push({
    manifest: "builtin (manifests)",
    field: "frozen",
    pattern: "bridge/manifests/**",
    skillRoot: aaRootAbs,
  });

  const searchDirs = [
    resolve(aaRootAbs, "bridge/manifests"),
    resolve(process.cwd(), "bridge/manifests"),
  ];

  const loadedFiles = new Set();

  for (const dir of searchDirs) {
    try {
      if (!existsSync(dir)) continue;
      const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
      for (const file of files) {
        if (loadedFiles.has(file)) continue;
        loadedFiles.add(file);
        try {
          const filePath = resolve(dir, file);
          const manifest = JSON.parse(readFileSync(filePath, "utf-8"));
          const skillRoot = manifest.skill_root || null;
          const cwdRepo = manifest.cwd_repo || null;
          if (Array.isArray(manifest.frozen)) {
            for (const pat of manifest.frozen) {
              rules.push({ manifest: file, field: "frozen", pattern: pat, skillRoot, cwdRepo });
            }
          }
          if (Array.isArray(manifest.readonly)) {
            for (const pat of manifest.readonly) {
              rules.push({ manifest: file, field: "readonly", pattern: pat, skillRoot, cwdRepo });
            }
          }
        } catch {
          // fail-open per manifest
        }
      }
    } catch {
      // fail-open per dir
    }
  }

  return rules;
}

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

function tokenize(cmd) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function extractRedirections(cmd) {
  const targets = [];
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }

    let matchLen = 0;
    if (cmd.slice(i, i + 3) === "1>>" || cmd.slice(i, i + 3) === "2>>") {
      matchLen = 3;
    } else if (cmd.slice(i, i + 2) === ">>" || cmd.slice(i, i + 2) === "1>" || cmd.slice(i, i + 2) === "2>" || cmd.slice(i, i + 2) === "&>") {
      matchLen = 2;
    } else if (ch === ">") {
      matchLen = 1;
    }

    if (matchLen > 0) {
      let pos = i + matchLen;
      while (pos < cmd.length && /\s/.test(cmd[pos])) pos++;
      if (pos < cmd.length) {
        let target = "";
        if (cmd[pos] === '"' || cmd[pos] === "'") {
          const q = cmd[pos];
          const endQ = cmd.indexOf(q, pos + 1);
          if (endQ !== -1) {
            target = cmd.slice(pos + 1, endQ);
            i = endQ;
          }
        } else {
          let endPos = pos;
          while (endPos < cmd.length && !/[\s;&|]/.test(cmd[endPos])) endPos++;
          target = cmd.slice(pos, endPos);
          i = endPos - 1;
        }
        if (target && !target.startsWith("&")) {
          targets.push(target);
        }
      }
    }
  }
  return targets;
}

function checkGitMerge(command, tokens, rules) {
  const mi = tokens.indexOf("merge");
  if (mi < 0) return;
  const branch = tokens.slice(mi + 1).find((x) => !x.startsWith("-"));
  if (!branch) return;

  const ci = tokens.lastIndexOf("-C");
  const repo = ci >= 0 && tokens[ci + 1] ? tokens[ci + 1] : process.cwd();

  let diffOutput;
  try {
    diffOutput = git(["-C", repo, "diff", "--name-only", `HEAD..${branch}`]);
  } catch {
    return;
  }
  if (!diffOutput) return;

  const files = diffOutput.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const file of files) {
    const fileAbs = resolve(repo, file);
    for (const rule of rules) {
      if (checkMatch(fileAbs, rule, repo) || checkMatch(file, rule, repo)) {
        deny(
          `[frozen-guard] git merge would modify protected path: ${file}\n` +
          `  Manifest: ${rule.manifest}\n` +
          `  Field: ${rule.field}\n` +
          `  Pattern: ${rule.pattern}\n` +
          `To intentionally bypass, append: # FROZEN-OK (or set FROZEN_GUARD_OFF=1)`
        );
      }
    }
  }
}

function checkCopyAndMove(command, tokens, rules) {
  if (tokens.length < 2) return;
  const first = basename(tokens[0]).toLowerCase().replace(/\.exe$/, "");
  const copyMoveCmds = ["cp", "copy", "copy-item", "mv", "move", "move-item", "rsync", "xcopy", "robocopy"];
  if (!copyMoveCmds.includes(first)) return;

  let dest = null;
  let sources = [];

  for (let i = 1; i < tokens.length; i++) {
    const tLower = tokens[i].toLowerCase();
    if (["-destination", "-dest", "-target"].includes(tLower) && tokens[i + 1]) {
      dest = tokens[i + 1];
      break;
    }
  }

  if (!dest) {
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i] === "-t" && tokens[i + 1]) {
        dest = tokens[i + 1];
        break;
      }
      if (tokens[i].startsWith("--target-directory=")) {
        dest = tokens[i].split("=")[1];
        break;
      }
    }
  }

  if (!dest) {
    const nonFlags = [];
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith("-") || tok.startsWith("/")) continue;
      nonFlags.push(tok);
    }
    if (nonFlags.length >= 2) {
      dest = nonFlags[nonFlags.length - 1];
      sources = nonFlags.slice(0, nonFlags.length - 1);
    } else if (nonFlags.length === 1 && copyMoveCmds.includes(first)) {
      dest = nonFlags[0];
    }
  }

  if (!dest) return;

  const targetsToCheck = [dest];
  for (const src of sources) {
    targetsToCheck.push(join(dest, basename(src)));
  }

  for (const target of targetsToCheck) {
    for (const rule of rules) {
      if (checkMatch(target, rule, process.cwd())) {
        deny(
          `[frozen-guard] Copy/move destination targets protected path: ${target}\n` +
          `  Manifest: ${rule.manifest}\n` +
          `  Field: ${rule.field}\n` +
          `  Pattern: ${rule.pattern}\n` +
          `To intentionally bypass, append: # FROZEN-OK (or set FROZEN_GUARD_OFF=1)`
        );
      }
    }
  }
}

function checkRedirections(command, rules) {
  const targets = extractRedirections(command);
  for (const target of targets) {
    for (const rule of rules) {
      if (checkMatch(target, rule, process.cwd())) {
        deny(
          `[frozen-guard] Shell redirection targets protected path: ${target}\n` +
          `  Manifest: ${rule.manifest}\n` +
          `  Field: ${rule.field}\n` +
          `  Pattern: ${rule.pattern}\n` +
          `To intentionally bypass, append: # FROZEN-OK (or set FROZEN_GUARD_OFF=1)`
        );
      }
    }
  }
}

function checkInplaceEditAndStream(command, tokens, rules) {
  if (tokens.length < 2) return;
  const first = basename(tokens[0]).toLowerCase().replace(/\.exe$/, "");

  if (first === "sed") {
    const hasInPlace = tokens.some((t) => t === "-i" || t.startsWith("-i") || t === "--in-place" || t.startsWith("--in-place="));
    if (hasInPlace) {
      const nonFlags = [];
      let skipNext = false;
      for (let i = 1; i < tokens.length; i++) {
        if (skipNext) { skipNext = false; continue; }
        const tok = tokens[i];
        if (["-e", "-f"].includes(tok)) { skipNext = true; continue; }
        if (tok.startsWith("-")) continue;
        nonFlags.push(tok);
      }
      const hasE = tokens.includes("-e");
      const files = hasE ? nonFlags : nonFlags.slice(1);
      for (const file of files) {
        for (const rule of rules) {
          if (checkMatch(file, rule, process.cwd())) {
            deny(
              `[frozen-guard] sed in-place edit targets protected path: ${file}\n` +
              `  Manifest: ${rule.manifest}\n` +
              `  Field: ${rule.field}\n` +
              `  Pattern: ${rule.pattern}\n` +
              `To intentionally bypass, append: # FROZEN-OK (or set FROZEN_GUARD_OFF=1)`
            );
          }
        }
      }
    }
  }

  if (first === "tee" || first === "tee-object") {
    const files = [];
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith("-")) {
        if (["-filepath", "-file"].includes(tok.toLowerCase()) && tokens[i + 1]) {
          files.push(tokens[i + 1]);
          i++;
        }
        continue;
      }
      files.push(tok);
    }
    for (const file of files) {
      for (const rule of rules) {
        if (checkMatch(file, rule, process.cwd())) {
          deny(
            `[frozen-guard] tee write targets protected path: ${file}\n` +
            `  Manifest: ${rule.manifest}\n` +
            `  Field: ${rule.field}\n` +
            `  Pattern: ${rule.pattern}\n` +
            `To intentionally bypass, append: # FROZEN-OK (or set FROZEN_GUARD_OFF=1)`
          );
        }
      }
    }
  }

  if (["out-file", "set-content", "add-content"].includes(first)) {
    const files = [];
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (["-filepath", "-path"].includes(tok.toLowerCase()) && tokens[i + 1]) {
        files.push(tokens[i + 1]);
        i++;
        continue;
      }
      if (tok.startsWith("-")) continue;
      files.push(tok);
    }
    for (const file of files) {
      for (const rule of rules) {
        if (checkMatch(file, rule, process.cwd())) {
          deny(
            `[frozen-guard] ${tokens[0]} targets protected path: ${file}\n` +
            `  Manifest: ${rule.manifest}\n` +
            `  Field: ${rule.field}\n` +
            `  Pattern: ${rule.pattern}\n` +
            `To intentionally bypass, append: # FROZEN-OK (or set FROZEN_GUARD_OFF=1)`
          );
        }
      }
    }
  }
}

function checkFileWriteTool(tool, toolInput, rules) {
  const target = toolInput.file_path || toolInput.notebook_path || "";
  if (!target) return;

  for (const rule of rules) {
    if (checkMatch(target, rule, process.cwd())) {
      deny(
        `[frozen-guard] ${tool} targets protected path: ${target}\n` +
        `  Manifest: ${rule.manifest}\n` +
        `  Field: ${rule.field}\n` +
        `  Pattern: ${rule.pattern}\n` +
        `To intentionally bypass, set FROZEN_GUARD_OFF=1`
      );
    }
  }
}

function main() {
  let input;
  try {
    input = parseJson(readStdinSync(0));
  } catch {
    return pass();
  }

  const tool = input.tool_name || "";
  const shellTools = new Set(["Bash", "PowerShell"]);
  const fileWriteTools = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
  if (!shellTools.has(tool) && !fileWriteTools.has(tool)) return pass();

  const rules = loadRules();
  if (rules.length === 0) return pass();

  if (fileWriteTools.has(tool)) {
    checkFileWriteTool(tool, input.tool_input || {}, rules);
    return pass();
  }

  const cmd = (input.tool_input && input.tool_input.command) || "";
  if (!cmd.trim()) return pass();

  for (const command of splitCommands(cmd)) {
    if (tool === "Bash" && /(?:^|\s)#\s*FROZEN-OK\b/.test(command)) continue;

    const tokens = tokenize(command);
    if (tokens.length === 0) continue;

    checkGitMerge(command, tokens, rules);
    checkCopyAndMove(command, tokens, rules);
    checkRedirections(command, rules);
    checkInplaceEditAndStream(command, tokens, rules);
  }

  return pass();
}

try {
  main();
} catch {
  process.exit(0);
}
// x
// x
// reg
// reg
// reg
// reg
// reg
// reg
// reg
// reg
// reg
// reg
// reg
// reg
// reg
// reg
// reg
// reg
