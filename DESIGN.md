# Agent Assemble (AA) — Design

AA is a **configurable, hierarchical multi-agent orchestrator** exposed over MCP.
You point a *front* agent (Claude, Codex, whatever) at the AA MCP server; it reads a
hierarchy **you** define and delegates coding tasks down that hierarchy. Nothing about the
shape is hardcoded — the front need not be Claude, the back need not be Antigravity/Codex.

## Core idea
- A **config** (`aa.config.jsonc`) declares **agents** (nodes) and **who delegates to whom** (edges).
- Any agent's `vendor` can be `claude | codex | antigravity` (extensible).
- An agent's `role` is `orchestrator` (delegates), `worker` (leaf), or `both` — a worker that
  itself delegates, enabling **nested** hierarchies like `Codex -> Antigravity`.
- The AA MCP server exposes tools so the *current* agent can inspect the graph and delegate down it.

## Config schema (`aa.config.jsonc`; `//` and `/* */` comments allowed)
```
version: 1
entry:   <agent-id>                 # the default orchestrator AA exposes
strict:  false                      # if true, aa_delegate enforces caller.delegates_to edges
agents:  { <id>: {
  vendor:       claude | codex | antigravity,
  model?:       string,             # vendor-specific model id/alias
  effort?:      low|medium|high|xhigh|max,
  role:         orchestrator | worker | both,
  delegates_to?: [<id>, ...]        # edges: who this node may hand work to
} }
```
Validation: `delegates_to` targets must be defined agents; the graph must be acyclic;
`entry` must have role `orchestrator` or `both`.

## MCP tool surface (implemented in `aa-mcp.mjs`)
- `aa_hierarchy()` → `{ entry, strict, agents:[{id,vendor,model,role,delegates_to}], edges:[[from,to]] }`
- `aa_agents()` → flat agent list
- `aa_delegate({ agent, task, cwd })` → dispatch `task` to `agent`, in an isolated git worktree;
  returns `{ status, agent, vendor, model, worktree, branch, files_changed, file_diff,
  merge_cmd, discard_cmd, exit_reason, raw_tail }`
- `aa_quota({ agent? })` → best-effort quota/health per vendor

## Dispatch (adapter model)
MVP dispatches **all** vendors uniformly through:
`oma agent:spawn <agent-id> <task> <session> -m <vendor> [--model <model>] --isolation worktree`
(oma already supports codex/antigravity/claude + worktree + diff). This mirrors the proven
prototype `~/conductor/conductor-mcp.mjs`. Per-vendor **direct-CLI adapters** (e.g. `agy` for
antigravity) live in `adapters/` as a documented extension point for setups where oma is not
wired for a vendor.

## Delegation semantics
`aa_delegate` validates the target exists. With `strict: true`, it also requires the target be
in the caller's `delegates_to`. Default (permissive): the calling agent is trusted to follow the
graph it read via `aa_hierarchy`.

## Files
- `aa-mcp.mjs` — the MCP server (zero-dep, Node ≥20, newline-delimited JSON-RPC 2.0 over stdio)
- `config/aa.config.example.jsonc` — copy to `aa.config.jsonc` and edit
- `adapters/` — optional per-vendor direct adapters (extension point)
- `README.md`, `package.json`, `.gitignore`, `LICENSE`

## Provenance
Generalizes the single-purpose prototype `~/conductor/conductor-mcp.mjs` (Claude=PM → Codex,
hardcoded chain) into an arbitrary, user-defined agent graph. Reuse its `runProc`, error
classification (`QUOTA/DEAD/TRANSIENT`), worktree parsing, and `computeDiff` helpers.
