# TeamCodex Integration in Agent Assemble (AA)

This document describes the integration architecture, configuration, and verification for TeamCodex account pool support in Agent Assemble (AA) v0.4.

## 1. Configuration Overview

AA supports delegating Codex tasks to a TeamCodex proxy account pool.

### Root Configuration (`aa.config.jsonc`)

Add the `teamcodex` root configuration block:

```jsonc
{
  "version": 2,
  "entry": "pm",
  "teamcodex": {
    "enabled": true,
    "module_path": "C:/Users/허동호/teamcodex-aa/src/codex.js",
    "base_url": "http://127.0.0.1:3457"
  },
  "agents": {
    "pm": {
      "role": "orchestrator",
      "chain": [{ "vendor": "claude" }],
      "delegates_to": ["coder-pool"]
    },
    "coder-pool": {
      "role": "worker",
      "chain": [
        {
          "vendor": "codex",
          "account_pool": "teamcodex",
          "account_id": "teamcodex-pool",
          "codex_home": "C:\\CodexHome",
          "model": "gpt-5.6-terra"
        }
      ]
    }
  }
}
```

### Validation Rules

1. `base_url`: Must use the `http` protocol, a loopback hostname (`127.0.0.1` or `localhost`), and an explicit port between `1` and `65535`. It must NOT contain authentication user info, URL paths, query parameters, or hash fragments.
2. `module_path`: Must be an absolute path pointing to an existing TeamCodex module file.
3. `account_pool`: Must be `'teamcodex'` when specified.
4. `account_id`: Must be `'teamcodex-pool'` when `account_pool` is `'teamcodex'`.
5. `codex_home`: Must be an absolute path used for CLI initialization.

---

## 2. Upstream Helper Import (`buildCodexProxyArgs`)

TeamCodex exports `buildCodexProxyArgs(port, userArgs)` which constructs the exact proxy CLI flags (as `string[]`):
- AA dynamically imports `buildCodexProxyArgs` via `adapters/teamcodex-helper.mjs`.
- If the module path does not exist, import fails, or `buildCodexProxyArgs` is missing/invalid, AA strictly throws an error without falling back to synthetic defaults.
- All upstream args are passed directly to `spawn` / `runProc` for both `exec` and `app-server` modes (e.g. `userArgs=['app-server', '--listen', 'stdio://']`).

### Preservation of Execution Parameters
- Model (`-m`), effort (`-c model_reasoning_effort=...`), working directory (`cwd`), and stdin prompt are passed intact.
- Proxy parameters are passed inline via CLI flags (`-c ...`) without writing to global configuration files (`~/.codex/config.toml`).

---

## 3. Honest Failure & No Secret Bypass

When `account_pool` is configured for a tier:
- If the TeamCodex pool fails or is disabled, AA reports an explicit failure (`FAILED`, `TRANSIENT`, or `DEAD`).
- AA **never** silently bypasses the pool to fall back to direct OpenAI accounts.
- `result` and `effective_chain` explicitly report `account_pool: 'teamcodex'` and `account_id_used: 'teamcodex-pool'`.

---

## 4. AppServer Daemon Isolation

In `adapters/codex-appserver.mjs`:
- The daemon tracks `_clientAccountPool`, `_clientTeamCodexBaseUrl`, and `_clientTeamCodexModulePath` alongside `_clientCodexHome`.
- Reusing an app-server daemon across different account pools, homes, endpoints, or module paths is strictly prohibited and throws an explicit error.

---

## 5. Cache Busting in Live MCP

In `aa-mcp.mjs`, `aa-impl.mjs` is hot-reloaded using dynamic import `import('./aa-impl.mjs?v=' + mtime)`.
To ensure child adapters (`adapters/codex.mjs`, `adapters/codex-appserver.mjs`, `adapters/teamcodex-helper.mjs`) are also refreshed live upon file modification (rather than returning stale Node ESM module cache hits):
- `aa-impl.mjs` imports child adapters dynamically using `importAdapter(relativePath)`, which appends `?v=${mtime}` based on the child adapter file's `mtimeMs`.
