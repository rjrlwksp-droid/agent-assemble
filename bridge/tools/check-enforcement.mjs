#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const script = fileURLToPath(import.meta.url);
const hooksDir = resolve(dirname(script), '../hooks');
const branch = 'aa/probe/0';

function git(repo, args, env = process.env) {
  return execFileSync('git', ['-C', repo, ...args], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, windowsHide: true,
  });
}

function settings(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) || {};
  } catch {
    return {};
  }
}

function wired(config, event, scriptName, tools = []) {
  const target = new RegExp(`(?:^|[\\\\/\\s"'])${scriptName.replace('.', '\\.')}($|[\\s"'])`);
  return config?.enabled !== false && Array.isArray(config?.[event]) && config[event].some(group => {
    if (!group || group.enabled === false) return false;
    if (tools.length && group.matcher && group.matcher !== '*') {
      try {
        if (!tools.some(tool => new RegExp(group.matcher).test(tool))) return false;
      } catch {
        return false;
      }
    }
    const handlers = Array.isArray(group.hooks) ? group.hooks : [group];
    return handlers.some(handler => handler?.enabled !== false &&
      (handler?.type == null || handler.type === 'command') &&
      typeof handler?.command === 'string' && target.test(handler.command));
  });
}

function runLiveProbes() {
  const probes = {};
  const temp = resolve(tmpdir());
  let repo;
  try {
    repo = mkdtempSync(join(temp, 'aa-enforcement-'));
    const env = { ...process.env, AA_STATE: join(repo, '.aa-state.json') };
    for (const flag of ['MERGE_GATE_OFF', 'AA_REVIEW_GATE_OFF', 'PM_WRITE_GUARD_OFF', 'PROTECTED_PATHS_OFF',
      'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete env[flag];

    const runGit = (...args) => git(repo, args, env);
    runGit('init', '-q', '--template=');
    for (const [key, value] of Object.entries({
      'user.name': 'AA Probe', 'user.email': 'probe@example.invalid', 'commit.gpgSign': 'false',
      'core.hooksPath': join(repo, 'no-hooks'), 'core.autocrlf': 'false',
    })) runGit('config', key, value);
    runGit('commit', '-qm', 'base', '--allow-empty');
    const base = runGit('rev-parse', 'HEAD').trim();
    runGit('checkout', '-qb', branch);
    writeFileSync(join(repo, 'source.mjs'), 'export const value = 1;\n');
    runGit('add', 'source.mjs');
    runGit('commit', '-qm', 'candidate');
    const candidate = runGit('rev-parse', 'HEAD').trim();
    runGit('checkout', '-q', '--detach', base);
    const diff = runGit('-c', 'core.quotepath=false', '--no-pager', 'diff', `${base}..${candidate}`);
    const diffSha = createHash('sha256').update(diff).digest('hex');
    const reviews = join(repo, '.git', 'aa-reviews');
    mkdirSync(reviews);

    const probe = (name, hook, payload, expected, reason, agy = false) => {
      try {
        const output = execFileSync(process.execPath, [join(hooksDir, hook)], {
          cwd: repo, env, input: JSON.stringify({ ...payload, cwd: repo }), encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000, windowsHide: true,
        }).trim();
        const response = output ? JSON.parse(output) : null;
        const decision = agy ? response?.decision : response?.hookSpecificOutput?.permissionDecision;
        const message = agy ? response?.reason : response?.hookSpecificOutput?.permissionDecisionReason;
        probes[name] = expected === 'allow' && !agy
          ? !output
          : decision === expected && (!reason || reason.test(message || ''));
      } catch {
        probes[name] = false;
      }
    };
    const command = `git merge ${branch}`;
    for (const [scenario, expected, reason, reviewer] of [
      ['unreviewed', 'deny', /independent review receipt missing/],
      ['selfReview', 'deny', /self-review blocked/, 'author'],
      ['independentPass', 'allow', null, 'reviewer'],
    ]) {
      if (reviewer) writeFileSync(join(reviews, `${diffSha}.json`), JSON.stringify({
        candidate_sha: candidate, review_verdict: 'PASS', author_agent: 'author', reviewer_agent: reviewer,
      }));
      probe(`claude.${scenario}`, 'merge-gate.mjs', { tool_name: 'Bash', tool_input: { command } }, expected, reason);
      probe(`antigravity.${scenario}`, 'agy-merge-review-gate.mjs',
        { toolCall: { name: 'run_command', args: { CommandLine: command } } }, expected, reason, true);
    }
    const write = file => ({ tool_name: 'Write', tool_input: { file_path: join(repo, file), content: 'probe\n' } });
    probe('pmWriteGuard.newSource', 'pm-write-guard.mjs', write('new.mjs'), 'deny', /new source files are denied outside allowed_paths/);
    probe('pmWriteGuard.markdown', 'pm-write-guard.mjs', write('notes.md'), 'allow');
    const agyWrite = file => ({ toolCall: { name: 'write_file', args: { Path: join(repo, file), Content: 'probe\n' } } });
    probe('agyPmWriteGuard.newSource', 'agy-pm-write-guard.mjs', agyWrite('new.mjs'), 'deny', /new source files are denied outside allowed_paths/, true);
    probe('agyPmWriteGuard.markdown', 'agy-pm-write-guard.mjs', agyWrite('notes.md'), 'allow', null, true);
  } catch {
    probes.fixtureSetup = false;
  } finally {
    if (repo && dirname(resolve(repo)) === temp) {
      try {
        rmSync(repo, { recursive: true, force: true });
      } catch {
        probes.fixtureCleanup = false;
      }
    }
  }
  return probes;
}

export function runEnforcementCheck(options = {}) {
  const { repo = process.cwd(), strict = false, claudeSettings = join(homedir(), '.claude', 'settings.json'), agySettings } = options;
  const claude = settings(claudeSettings);
  const agy = (agySettings ? [agySettings] : [join(repo, '.agents', 'hooks.json'), join(homedir(), '.gemini', 'config', 'hooks.json')])
    .map(settings);
  let hooksPath = '';
  try {
    hooksPath = git(repo, ['config', '--get', 'core.hooksPath']).trim();
  } catch { /* unset or unavailable */ }

  const wiring = {
    'claude.mergeGate': claude.disableAllHooks !== true && wired(claude.hooks, 'PreToolUse', 'merge-gate.mjs', ['Bash', 'PowerShell']),
    'claude.pmWriteGuard': claude.disableAllHooks !== true && wired(claude.hooks, 'PreToolUse', 'pm-write-guard.mjs', ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']),
    'claude.incidentBrief': claude.disableAllHooks !== true && wired(claude.hooks, 'SessionStart', 'incident-brief.mjs'),
    'claude.sessionDigest': claude.disableAllHooks !== true && wired(claude.hooks, 'Stop', 'session-digest.mjs'),
    'antigravity.mergeGate': agy.some(config => [config, config.hooks, config['aa-merge-review-gate']]
      .some(group => wired(group, 'PreToolUse', 'agy-merge-review-gate.mjs', ['run_command']))),
    'antigravity.pmWriteGuard': ['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']
      .every(tool => agy.some(config => [config, config.hooks, config['aa-pm-write-guard'], config['aa-merge-review-gate']]
        .some(group => wired(group, 'PreToolUse', 'agy-pm-write-guard.mjs', [tool])))),
    'git.hooksPath': /(?:^|\/)bridge\/githooks(?:\/|$)/.test(hooksPath.replace(/\\/g, '/')),
  };
  const probes = runLiveProbes();
  const missingWiring = Object.keys(wiring).filter(key => !wiring[key]);
  const failedProbes = Object.keys(probes).filter(key => !probes[key]);
  const ok = !failedProbes.length && (!strict || !missingWiring.length);
  return { ok, exitCode: ok ? 0 : 1, strict, hooksPath, wiring, probes, missingWiring, failedProbes };
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const { values } = parseArgs({ options: {
    json: { type: 'boolean' }, strict: { type: 'boolean' }, repo: { type: 'string' },
    'claude-settings': { type: 'string' }, 'agy-settings': { type: 'string' },
  } });
  const result = runEnforcementCheck({
    repo: values.repo, strict: values.strict, claudeSettings: values['claude-settings'], agySettings: values['agy-settings'],
  });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log('=== Enforcement Probe Summary ===');
    for (const [name, configured] of Object.entries(result.wiring)) console.log(`[${name}] configured: ${configured}`);
    for (const [name, passed] of Object.entries(result.probes)) console.log(`[${name}] observed: ${passed ? 'PASS' : 'FAIL'}`);
  }
  process.exitCode = result.exitCode;
}
