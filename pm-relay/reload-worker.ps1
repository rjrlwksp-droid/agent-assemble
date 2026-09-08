$ErrorActionPreference = 'Stop'
$relayStatePath = Join-Path $env:USERPROFILE '.config\teamcodex.server.json'
$relayState = Get-Content -Raw -Encoding UTF8 -LiteralPath $relayStatePath | ConvertFrom-Json
$relayWorker = Get-CimInstance Win32_Process -Filter "ProcessId = $($relayState.workerPid)"
if ($relayWorker.ParentProcessId -ne $relayState.pid -or $relayWorker.CommandLine -notlike '*teamcodex-aa*server*') { throw 'Worker identity mismatch; reload cancelled' }
$relayStatus = Invoke-RestMethod -Uri "http://127.0.0.1:$($relayState.port)/teamclaude/status"
if (($relayStatus.accounts | Measure-Object -Property inflight -Sum).Sum -ne 0) { throw 'Active requests; reload deferred' }
Stop-Process -Id $relayState.workerPid -Force
Start-Sleep -Milliseconds 1800
$relayAfter = Invoke-RestMethod -Uri "http://127.0.0.1:$($relayState.port)/teamclaude/status"
$relayNewState = Get-Content -Raw -Encoding UTF8 -LiteralPath $relayStatePath | ConvertFrom-Json
if ($relayNewState.pid -ne $relayState.pid -or !$relayAfter.aaPmRelay.enabled) { throw 'Relay did not load with the original supervisor' }
[pscustomobject]@{ originalSupervisor=$relayState.pid; oldWorker=$relayState.workerPid; newWorker=$relayNewState.workerPid; relay=$relayAfter.aaPmRelay } | ConvertTo-Json -Compress
