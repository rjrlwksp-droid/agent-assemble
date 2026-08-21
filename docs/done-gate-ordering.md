# Done-gate ordering

`done-gate` blocks a session when its latest state-changing record has no later verification record.
It reads `commands[].cmd` and `commands[].ts` for state changes, and `verifications[].ts` for verification time.
State changes are `Write`, `Edit`, `NotebookEdit`, or commands containing `rm`, `mv`, `git merge`, `git reset`, `git checkout --`, or `mkdir`.
Existing changed-code coverage checks still apply separately.

Run these PowerShell commands from the repository root. Each uses a unique `bench-` session and only writes its temporary ledger.

```powershell
$s = "bench-n14-ordering-block-$PID"; @{session_id=$s;tool_name='Bash';tool_input=@{command='mkdir orphan-dir'};tool_response=@{is_error=$false}} | ConvertTo-Json -Compress -Depth 3 | node bridge/hooks/post-tool-ledger.mjs; @{session_id=$s;cwd='.'} | ConvertTo-Json -Compress | node bridge/hooks/done-gate.mjs
```

This prints a block containing `마지막 상태 변경` and `그 뒤 검증 없음`.

```powershell
$s = "bench-n14-ordering-pass-$PID"; @{session_id=$s;tool_name='Bash';tool_input=@{command='mkdir orphan-dir'};tool_response=@{is_error=$false}} | ConvertTo-Json -Compress -Depth 3 | node bridge/hooks/post-tool-ledger.mjs; @{session_id=$s;tool_name='Bash';tool_input=@{command='node --check bridge/hooks/done-gate.mjs'};tool_response=@{is_error=$false}} | ConvertTo-Json -Compress -Depth 3 | node bridge/hooks/post-tool-ledger.mjs; @{session_id=$s;cwd='.'} | ConvertTo-Json -Compress | node bridge/hooks/done-gate.mjs
```

This passes with empty output (`{}`). Set `DONE_GATE_OFF=1` to bypass the gate if an ordering false positive must be released.
