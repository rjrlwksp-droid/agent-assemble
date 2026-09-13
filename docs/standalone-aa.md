# Standalone AA

## Runtime boundary

AA runs as its own MCP stdio server. The current desktop PM remains the MCP client and
loads `aa-mcp.mjs`; AA does not require Paseo to start, route work, or audit its source.
The MCP shim loads `aa-impl.mjs`, which dispatches through AA's adapters:

- configured Codex account-pool work can use TeamCodex;
- Claude and Antigravity work use their direct AA adapters;
- read-only Codex quota telemetry comes only from TeamCodex's loopback
  `/teamcodex/status` and `/teamcodex/quota/status` endpoints.

Ordinary 5-hour and 7-day windows are the general telemetry fields. Luna Reserve is a
separate pool and must not be copied into those fields. Missing, stale, malformed, or
ambiguous observations are unknown; they are not zero and do not make an account ready.

## Operational boundary

Standalone registration is a desktop MCP configuration task performed outside this
repository change. Do not reattach AA's PM relay to the production TeamCodex proxy, and
do not stop, restart, signal, debug, or replace the production proxy or quota widget.
Paseo removal and live registration/verification are separate PM operations.

## Audit context

`node grader/aa-audit.mjs` uses this repository-owned document as its default target
context. A caller can select another file with `--context <file>` or
`AA_AUDIT_CONTEXT`. The old `--paseo <file>` and `AA_AUDIT_PASEO` names remain only as
explicit compatibility aliases; there is no built-in Paseo document path and no Paseo
startup dependency. `--rounds <file>` remains optional audit history.
