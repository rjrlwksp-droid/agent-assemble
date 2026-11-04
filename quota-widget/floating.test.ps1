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
        '/api/status' { return [pscustomobject]@{ ok = $true; accounts = @(1, 2, 4 | ForEach-Object { [pscustomobject]@{ accountId = "codex-$_"; name = "Codex $_"; quota = [pscustomobject]@{ unified5h = 100; unified7d = 84; unified5hReset = '2026-09-11T17:33:58Z' }; pools = [pscustomobject]@{ reserve = [pscustomobject]@{ primary = [pscustomobject]@{ windowDurationMins = 10080; remainingPercent = 93; resetsAt = '2026-09-18T00:00:00Z' } } } } }) } }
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
            $expectedWidth = if ($failure) { 80 } else { 228 }
            if ($bitmap.Width -ne $expectedWidth -or $bitmap.Height -ne 142) { throw "Preview layout differs from widget: $($bitmap.Width)x$($bitmap.Height)" }
        } finally { $bitmap.Dispose() }
    } finally {
        if (Test-Path -LiteralPath $preview) { Remove-Item -LiteralPath $preview }
    }
}
Write-Output 'PASS: compact captions, zero disabled, reason/details retained, bounded GET preview PNG is 228x142 for 1,2,4 and 80x142 when unavailable'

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

# Exercise actual membership normalization, WinForms controls, icon replacement, layout, and reset targets.
foreach ($name in @(
    'Get-DurationWindow', 'Test-AuthoritativeStatus', 'ConvertTo-WidgetAccounts', 'Get-UsedPercent',
    'Get-RemainingPercent', 'Format-Percentage', 'Format-WindowDetail', 'Format-RemainLabel',
    'Format-Tooltip', 'New-QuotaIconBitmap', 'New-ScaledQuotaIconBitmap', 'Sync-WidgetAccounts',
    'Update-WidgetIcons'
)) {
    $fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    Invoke-Expression $fn.Extent.Text
}
Add-Type -AssemblyName System.Windows.Forms
$iconSize = 64; $btnHeight = 20; $gap = 10; $padding = 8; $formHeight = 142
$baseUrl = 'http://127.0.0.1:3470'
$dragMouseDown = {}; $dragMouseMove = {}; $dragMouseUp = {}
$form = New-Object Windows.Forms.Form
$form.FormBorderStyle = [Windows.Forms.FormBorderStyle]::None
$form.Size = New-Object Drawing.Size 80, $formHeight
$workingArea = New-Object Drawing.Rectangle 0, 0, 1920, 1080
$activityLabel = New-Object Windows.Forms.Label
$form.Controls.Add($activityLabel)
$contextMenu = New-Object Windows.Forms.ContextMenuStrip
$resetSeparator = $contextMenu.Items.Add('-')
[void]$contextMenu.Items.Add('Open dashboard')
[void]$contextMenu.Items.Add('Exit')
$toolTip = New-Object Windows.Forms.ToolTip
$script:pictureBoxes = @(); $script:resetButtons = @()

function New-MockAccount([int]$Number) {
    [pscustomobject]@{
        accountId = "codex-$Number"
        name = "Codex $Number"
        quota = [pscustomobject]@{ unified5h = 80; unified7d = 60 }
    }
}
function New-MockStatus([int[]]$Numbers) {
    [pscustomobject]@{ ok = $true; accounts = @($Numbers | ForEach-Object { New-MockAccount $_ }) }
}
function Assert-Membership([int[]]$Numbers, [int]$Width) {
    $actual = @($script:pictureBoxes | ForEach-Object Number)
    if (($actual -join ',') -ne ($Numbers -join ',')) { throw "Membership mismatch: $($actual -join ',')" }
    if ($form.Width -ne $Width) { throw "Layout width mismatch: $($form.Width)" }
    if ($script:resetButtons.Count -ne $Numbers.Count) { throw 'Reset button count mismatch' }
    for ($i = 0; $i -lt $Numbers.Count; $i++) {
        $id = "codex-$($Numbers[$i])"
        if ($script:resetButtons[$i].AccountId -ne $id -or $script:resetButtons[$i].Button.Tag -ne "$baseUrl/#reset=$id") { throw "Wrong reset target for $id" }
        if ($contextMenu.Items[$i].Tag -ne "$baseUrl/#reset=$id") { throw "Wrong reset menu target for $id" }
    }
}

try {
    Update-WidgetIcons $null
    Assert-Membership @() 80
    Update-WidgetIcons (New-MockStatus @(1, 2, 3, 4))
    Assert-Membership @(1, 2, 3, 4) 302
    $removedThree = $script:pictureBoxes[2].PictureBox
    Update-WidgetIcons (New-MockStatus @(1, 2, 4))
    Assert-Membership @(1, 2, 4) 228
    if (-not $removedThree.IsDisposed) { throw 'Removed account control was not disposed' }
    if ($toolTip.GetToolTip($script:pictureBoxes[2].PictureBox) -notlike 'Codex 4*') { throw 'Sparse account mapped by array index' }

    Update-WidgetIcons (New-MockStatus @(4))
    Assert-Membership @(4) 80
    $removedFour = $script:pictureBoxes[0].PictureBox
    Update-WidgetIcons (New-MockStatus @())
    Assert-Membership @() 80
    if (-not $removedFour.IsDisposed) { throw 'Empty membership did not dispose controls' }
    Update-WidgetIcons (New-MockStatus @(2, 4))
    Assert-Membership @(2, 4) 154

    foreach ($bad in @($null, [pscustomobject]@{}, [pscustomobject]@{ ok = $false; accounts = @() }, [pscustomobject]@{ ok = $true; accounts = [pscustomobject]@{ name = 'not-an-array' } })) {
        $oldImages = @($script:pictureBoxes | ForEach-Object { $_.PictureBox.Image })
        Update-WidgetIcons $bad
        Assert-Membership @(2, 4) 154
        for ($i = 0; $i -lt $oldImages.Count; $i++) {
            if ([object]::ReferenceEquals($oldImages[$i], $script:pictureBoxes[$i].PictureBox.Image)) { throw 'Failed status did not repaint unavailable icon' }
            if ($toolTip.GetToolTip($script:pictureBoxes[$i].PictureBox) -notlike '*알 수 없음*') { throw 'Failed status did not render unavailable quota' }
        }
    }
    Update-WidgetIcons (New-MockStatus @(7))
    Assert-Membership @(7) 80
    Update-WidgetIcons ([pscustomobject]@{ ok = $true; accounts = @([pscustomobject]@{ name = 'Codex 3' }) })
    Assert-Membership @(3) 80
} finally {
    foreach ($entry in @($script:pictureBoxes)) { if ($null -ne $entry.PictureBox.Image) { $entry.PictureBox.Image.Dispose() } }
    $toolTip.Dispose(); $contextMenu.Dispose(); $form.Dispose()
}
Write-Output 'PASS: cold/failure has no phantom accounts; authoritative 4->1,2,4->single->empty->re-add compacts; failures retain unavailable; ID/name fallback reset targets have no array index assumption'
