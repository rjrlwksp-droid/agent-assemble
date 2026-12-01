import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const installer = new URL('../install.ps1', import.meta.url);
const source = readFileSync(installer, 'utf8');
const wiring = source.slice(source.indexOf('if (-not $SkipHooks)'), source.indexOf("Write-Step 'Section 5:"));

test('installer declares SkipHooks and wires the requested enforcement hooks', () => {
  assert.match(source, /^param\s*\([^)]*\[switch\]\$SkipHooks\b/m);
  assert.match(wiring, /^if \(-not \$SkipHooks\)/);
  const claudeStart = wiring.indexOf("if ($ChosenFront -eq 'claude')");
  const agyStart = wiring.indexOf("elseif ($ChosenFront -eq 'antigravity')");
  assert.ok(claudeStart >= 0 && agyStart > claudeStart);
  const claude = wiring.slice(claudeStart, agyStart);
  const antigravity = wiring.slice(agyStart);
  assert.match(claude, /Join-Path \$HOME '\.claude\/settings\.json'/);
  assert.match(claude, /Event = 'PreToolUse'; Matcher = 'Bash\|PowerShell';[^\n]+\$RepoRoot 'bridge\\hooks\\merge-gate\.mjs'/);
  assert.match(claude, /Event = 'PreToolUse'; Matcher = 'Edit\|MultiEdit\|Write\|NotebookEdit';[^\n]+\$RepoRoot 'bridge\\hooks\\pm-write-guard\.mjs'/);
  assert.match(claude, /Event = 'SessionStart';[^\n]+\$RepoRoot 'bridge\\hooks\\incident-brief\.mjs'/);
  assert.match(claude, /Event = 'Stop';[^\n]+\$RepoRoot 'bridge\\hooks\\session-digest\.mjs'/);
  assert.match(antigravity, /Join-Path \$HOME '\.gemini\/config\/hooks\.json'/);
  assert.match(antigravity, /Bucket = 'aa-merge-review-gate'; Event = 'PreToolUse'; Matcher = 'run_command';[^\n]+\$RepoRoot 'bridge\\hooks\\agy-merge-review-gate\.mjs'/);
  assert.match(antigravity, /Bucket = 'aa-pm-write-guard'; Event = 'PreToolUse'; Matcher = '\^\(write_file\|edit_file\|write_to_file\|replace_file_content\|multi_replace_file_content\)\$';[^\n]+\$RepoRoot 'bridge\\hooks\\agy-pm-write-guard\.mjs'/);
  assert.match(wiring, /if \(Test-Path -LiteralPath \(Join-Path \$RepoRoot '\.git'\)\) \{\s*try \{\s*& git -C \$RepoRoot config core\.hooksPath bridge\/githooks\s*if \(\$LASTEXITCODE -ne 0\) \{ Write-Warn [^\n]+\s*& git -C \$RepoRoot config merge\.ff false\s*if \(\$LASTEXITCODE -ne 0\) \{ Write-Warn /);
});

test('installer backs up existing settings before writing UTF-8 without BOM', () => {
  assert.match(wiring, /function Ensure-JsonHookEntry\b[\s\S]*?if \(\$exists\) \{\s*\[System\.IO\.File\]::Copy\(\$Path, "\$Path\.bak-aa-\$Timestamp", \$true\)[\s\S]*?Write-FileNoBom -Path \$Path -Content \$json/);
  assert.match(source, /\$Utf8NoBom = New-Object System\.Text\.UTF8Encoding \$false/);
});

test('installer validates enforcement and contains no hardcoded personal paths', () => {
  assert.match(source, /Write-Step 'Section 5:[^\n]+[\s\S]*?& node \(Join-Path \$RepoRoot 'bridge\\tools\\check-enforcement\.mjs'\)/);
  assert.doesNotMatch(source, /\b[A-Za-z]:[\\/](?!\/)|[\\/](?:Users|home)[\\/][^\s'"$]+|\\\\[^\\\s'"$]+\\[^\\\s'"$]+|\/root\//i);
});

test('installer parses as PowerShell when a shell is available', (t) => {
  const script = `
$tokens = $parseErrors = $null
$null = [System.Management.Automation.Language.Parser]::ParseFile($env:AA_INSTALLER_TEST_PATH, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) {
    $parseErrors | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }
    exit 1
}
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  for (const shell of ['pwsh', 'powershell']) {
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      env: { ...process.env, AA_INSTALLER_TEST_PATH: fileURLToPath(installer) },
      timeout: 15_000,
    });
    if (result.error?.code === 'ENOENT') continue;
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${shell} syntax check failed:\n${result.stderr}`);
    return;
  }
  t.skip('Neither pwsh nor powershell is available');
});
