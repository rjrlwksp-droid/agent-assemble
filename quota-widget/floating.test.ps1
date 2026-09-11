$ErrorActionPreference = 'Stop'
$path = Join-Path $PSScriptRoot 'floating.ps1'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-CreditCount' }, $true)
Invoke-Expression $fn.Extent.Text
$json = '{"availableCount":0}' | ConvertFrom-Json
Write-Output "ConvertFrom-Json zero type: $($json.availableCount.GetType().FullName)"
if (-not (Test-CreditCount $json.availableCount)) { throw 'JSON zero rejected' }
if (-not (Test-CreditCount ([int64]0))) { throw 'Int64 zero rejected' }
foreach ($value in @($null, -1, 0.5, '0', $true, [double]::NaN, [double]::PositiveInfinity, 9007199254740992)) {
    if (Test-CreditCount $value) { throw "Invalid value accepted: $value" }
}
foreach ($value in @(0, [int64]0, [int64]1, 1.0)) {
    if (-not (Test-CreditCount $value)) { throw "Valid value rejected: $value" }
}
Write-Output 'PASS: zero/Int64/nonnegative integers accepted; null/noninteger/invalid values rejected; full script parsed without GUI execution'

foreach ($name in @('Get-PropertyValue', 'Get-ResetDisplay', 'Format-ActivityLine', 'ConvertTo-NullablePercentage', 'Format-ResetLocal', 'Format-Reserve')) {
    $fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    Invoke-Expression $fn.Extent.Text
}
$zero = Get-ResetDisplay ([pscustomobject]@{ availableCount = [int64]0 })
if ($zero.Text -ne '리셋 0개' -or $zero.Enabled) { throw 'Zero display/disabled regression' }
$positive = Get-ResetDisplay ([pscustomobject]@{ availableCount = 3 })
if ($positive.Text -ne '리셋 3개' -or -not $positive.Enabled) { throw 'Count caption regression' }
$unknown = Get-ResetDisplay ([pscustomobject]@{ availableCount = $null; error = '조회 실패 사유' })
if ($unknown.Text -ne '리셋 ?' -or $unknown.Hint -ne '조회 실패 사유') { throw 'Unknown caption/reason regression' }
$entry = [pscustomobject]@{ account = 'codex-1'; model = 'gpt-6-astra'; status = 'running'; startedAt = '2026-09-11T00:00:00Z'; method = 'POST'; path = '/v1/responses'; durationMs = 1200 }
if ((Format-ActivityLine $entry -Brief) -ne 'C1 · 요청 모델 gpt-6-astra · 실행 중') { throw 'Running caption regression' }
if ((Format-ActivityLine $entry) -notlike '*2026-09-11T00:00:00Z*POST*/v1/responses*1.2s') { throw 'Detailed tooltip regression' }
$entry.model = ''; $entry.status = 200
if ((Format-ActivityLine $entry -Brief) -ne 'C1 · 요청 모델 확인 불가 · 완료') { throw 'Completed caption regression' }

# Exercise the actual PNG branch with deterministic GET responses, without a UI or server mutation.
$previewProbe = @{ Failure = $false; Calls = (New-Object 'System.Collections.Generic.List[string]') }
function Invoke-RestMethod {
    param($Uri, $Method, $TimeoutSec)
    if ($Method -ne 'Get' -or $TimeoutSec -gt 3 -or $TimeoutSec -lt 1) { throw 'Unbounded/non-GET preview request' }
    $previewProbe.Calls.Add(([uri]$Uri).AbsolutePath)
    if ($previewProbe.Failure) { throw 'Simulated unavailable API' }
    switch (([uri]$Uri).AbsolutePath) {
        '/api/status' { return [pscustomobject]@{ accounts = @(1..4 | ForEach-Object { [pscustomobject]@{ name = "Codex $_"; quota = [pscustomobject]@{ unified5h = 100; unified7d = 84; unified5hReset = '2026-09-11T17:33:58Z' }; pools = [pscustomobject]@{ reserve = [pscustomobject]@{ primary = [pscustomobject]@{ windowDurationMins = 10080; remainingPercent = 93; resetsAt = '2026-09-18T00:00:00Z' } } } } }) } }
        '/api/reset/status' { return [pscustomobject]@{ accounts = @([pscustomobject]@{ accountId = 'codex-1'; availableCount = 0 }, [pscustomobject]@{ accountId = 'codex-2'; availableCount = 3 }) } }
        '/api/activity' { return [pscustomobject]@{ state = 'idle'; active = @(); recent = @($entry) } }
        default { throw 'Unexpected endpoint' }
    }
}
Add-Type -AssemblyName System.Drawing
foreach ($failure in @($false, $true)) {
    $previewProbe.Failure = $failure
    $previewProbe.Calls.Clear()
    $preview = Join-Path ([IO.Path]::GetTempPath()) ("floating-qa-" + [guid]::NewGuid() + '.png')
    try {
        & $path -PreviewPath $preview
        if (($previewProbe.Calls -join ',') -ne '/api/status,/api/reset/status,/api/activity') { throw 'Preview did not fetch all three APIs' }
        $bitmap = [Drawing.Bitmap]::FromFile($preview)
        try {
            if ($bitmap.Width -ne 302 -or $bitmap.Height -ne 142) { throw 'Preview layout differs from widget' }
        } finally { $bitmap.Dispose() }
    } finally {
        if (Test-Path -LiteralPath $preview) { Remove-Item -LiteralPath $preview }
    }
}
Write-Output 'PASS: compact captions, zero disabled, reason/details retained, bounded GET preview PNG generated for success and failure without GUI'

if ((Format-Reserve ([pscustomobject]@{ primary = [pscustomobject]@{ windowDurationMins = 10080; remainingPercent = 93 } }) -Brief) -ne 'R 7d 93%') { throw 'Reserve duration regression' }
if ((Format-Reserve $null -Brief) -ne 'Reserve ?') { throw 'Missing reserve regression' }

# Incomplete HTTP tasks must return immediately without reading Result or repainting.
$fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Complete-StatusAsync' }, $true)
Invoke-Expression $fn.Extent.Text
$script:statusTask = [pscustomobject]@{ IsCompleted = $false }
function Update-WidgetIcons { throw 'Pending request must not repaint' }
Complete-StatusAsync
$script:statusTask = $null
Write-Output 'PASS: pending status task returns without blocking or repainting'
