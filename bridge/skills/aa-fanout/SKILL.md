---
name: aa-fanout
description: Dispatch isolated, manifest-defined work to AA coder slots while keeping the PM context to compact summaries and independent oracle results.
---

# AA fanout dispatcher

Use this skill when a task has independent units of work and the PM must avoid receiving each coder's full implementation transcript. Treat `bridge/fanout.schema.json` as frozen: read and validate against it before dispatching. Do not edit it or any file under `bridge/manifests/`.

## Procedure

1. Read the selected manifest in full, then read `bridge/fanout.schema.json` in full. Resolve every manifest field according to the frozen schema; do not infer replacement fields or silently repair an invalid manifest.
2. Execute or otherwise evaluate `unit_enum` **before dispatch** and record the complete, ordered unit list. Do not start a coder until the unit list is known.
3. Expand the manifest's per-unit write paths for every planned slot. For every pair of concurrently eligible slots, calculate the set intersection of their write-path sets. The intersection must be empty. If any path overlaps, stop: repartition the manifest or run non-overlapping phases; never rely on timing or git conflict resolution.
4. For each `global_state` item, inject its slot-specific `redirect_env` into that slot's `aa_delegate` task environment. Confirm the redirect is present before dispatch; a global-state file must never be shared by concurrent slots.
5. Honor `concurrency.key`: units with the same key are serialized, including across batches. Different keys may run concurrently only after the write-path check passes.
6. Honor `slot_plan` exactly. If `slot_plan.pin` is present, pass its `model` and `effort` unchanged to AA. Never pass `effort: "ultra"`.
7. When `slot_plan.strategy` is `stride`, give slot *i* its assigned indices (`i`, `i + slot_count`, `i + 2 × slot_count`, …) as one task. Submit all slots in **one** `aa_delegate_many({ tasks: [...] })` call. The receiving coder loops through its complete stride itself; do not make round-based repeated delegate calls.
8. Otherwise dispatch only the validated, non-conflicting tasks through `aa_delegate` or one `aa_delegate_many` call (maximum four tasks and no repeated `agent`). Ask coders to return a compact summary, changed paths, commands run, and blockers—not raw command output. If output can be large, have the coder use `bridge/bin/aa-run.mjs` and return its concise result.
9. Collect results as operational notes only. The PM independently runs the manifest's `oracle.cmd` from the required repository context and makes the accept/reject decision from that result.
10. Run the frozen/readonly diff gate after collection. Mechanically reject any diff that touches a manifest-declared `frozen` or `readonly` path, even if a coder says the edit was necessary. Do not accept based on self-report, a claimed test pass, or a review summary.

## Non-negotiable invariants

- A coder's self-report is reference material only; it is never acceptance evidence.
- Any diff touching `frozen` or `readonly` is rejected mechanically.
- `oracle.cmd` must be supplied by the repository before this dispatch. Never use an oracle created or modified by this dispatch.
- A `slot_plan.pin` model and effort are passed through exactly. `ultra` effort is prohibited.
- A shared write path, missing `redirect_env`, unknown unit enumeration, or invalid manifest stops dispatch rather than being guessed around.
- Use `aa_review({ agent, cwd, worktree })` only as supplementary review. It does not replace the PM's direct oracle run.
