# AA bridge

AA bridge is the thin boundary between a PM and AA's local multi-agent dispatcher. It fans isolated work out to `coder-cx`, `coder-gem`, and `coder-cla`, while keeping the PM context small: coders return compact summaries and large command output stays in a log.

`bridge/fanout.schema.json` is the frozen contract for manifests. The `aa-fanout` skill reads it before dispatch, proves concurrent write sets do not overlap, redirects slot-local global state, and requires the PM to judge results with the repository-provided oracle.

## `aa-run`

Run it from the repository root (or pass an absolute `--log` path):

```powershell
node bridge/bin/aa-run.mjs -- npm test
```

```powershell
node bridge/bin/aa-run.mjs --tail 12 --log C:\Temp\aa-build.log -- npm run build
```

```powershell
node bridge/bin/aa-run.mjs --json --tail 5 -- node -e "console.log('ready')"
```

CLI interface:

- `--tail N` — show the final `N` log lines; default `40`, allowed range `0`–`60`.
- `--log PATH` — write output to this path; relative paths are resolved from the current working directory.
- `--json` — write the four-item completion report as one UTF-8 JSON line instead of the text report.
- `--` — required separator; everything after it is the command and its arguments.

Without `--log`, aa-run appends to a new absolute file at `%TEMP%\aa-run\aa-run-<UTC timestamp>-<pid>.log` (the equivalent of Node's `os.tmpdir()` on the host). It streams child stdout and stderr directly to that file, so it does not retain a large command transcript in memory. Completion output contains only the absolute log path, total bytes and lines, the requested tail, and the exit status. Log bytes are decoded as UTF-8 only for the small tail report; the stored stream is written unchanged, so Korean UTF-8 output is preserved on Windows consoles that would otherwise use cp949.

## Adding a manifest

1. Add the manifest under `bridge/manifests/` using only fields defined by `bridge/fanout.schema.json`.
2. Define `unit_enum`, per-unit write paths, `global_state` redirects, concurrency keys, and an existing repository oracle command.
3. Before dispatch, use `aa-fanout` to enumerate units and prove concurrent slot write sets have empty intersections. If any overlap exists, redesign the partition or serialize it.
4. For a `slot_plan.strategy` of `stride`, send one `aa_delegate_many` request with each slot's complete stride; the slot performs its own loop.

## Known limitations

- aa-run preserves the bytes it receives, but stdout and stderr are separate OS streams; their relative ordering in a combined log reflects arrival order at the wrapper.
- The tail is intentionally limited to 60 lines. Inspect the log file for full output.
- aa-run forwards process exit codes. A signal-terminated child is reported as `Exit code: signal ...` and the wrapper uses the platform signal-status convention.
- The bridge does not make unsafe manifests safe: overlapping writes, shared global state, or an oracle authored during the same dispatch must be rejected by the PM.
