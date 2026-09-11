[CmdletBinding()]
param(
    [string]$StatusUrl = 'http://127.0.0.1:3470/api/status',
    [string]$DashboardUrl = 'http://127.0.0.1:3470/',
    [ValidateRange(2, 3600)]
    [int]$RefreshSeconds = 10,
    [string]$RenderPreview
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$AccountCount = 4

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace QuotaWidget {
    public static class NativeMethods {
        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool DestroyIcon(IntPtr handle);
    }
}
'@

function Assert-LocalUrl {
    param(
        [Parameter(Mandatory = $true)][string]$Value,
        [string]$RequiredPath
    )

    $uri = $null
    if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -ne 'http' -or
        $uri.Host -ne '127.0.0.1' -or
        -not [string]::IsNullOrEmpty($uri.UserInfo) -or
        -not [string]::IsNullOrEmpty($uri.Query) -or
        -not [string]::IsNullOrEmpty($uri.Fragment)) {
        throw 'Only plain HTTP loopback URLs on 127.0.0.1 are allowed.'
    }
    if ($RequiredPath -and $uri.AbsolutePath -ne $RequiredPath) {
        throw "URL path must be $RequiredPath"
    }
}

function Get-PropertyValue {
    param($InputObject, [string]$Name)
    if ($null -eq $InputObject) { return $null }
    $property = $InputObject.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function ConvertTo-NullablePercentage {
    param($Value)
    if ($null -eq $Value) { return $null }
    $number = 0.0
    if (-not [double]::TryParse(
        [string]$Value,
        [Globalization.NumberStyles]::Float,
        [Globalization.CultureInfo]::InvariantCulture,
        [ref]$number
    )) { return $null }
    if ([double]::IsNaN($number) -or [double]::IsInfinity($number) -or $number -lt 0 -or $number -gt 100) {
        return $null
    }
    return $number
}

function Get-DurationWindow {
    param($Account, [int]$DurationMinutes)
    foreach ($window in @(Get-PropertyValue $Account 'windows')) {
        if ($null -eq $window) { continue }
        $duration = Get-PropertyValue $window 'windowDurationMins'
        if ($null -ne $duration -and [int]$duration -eq $DurationMinutes) {
            return [pscustomobject]@{
                UsedPercent = ConvertTo-NullablePercentage (Get-PropertyValue $window 'usedPercent')
                ResetsAt = Get-PropertyValue $window 'resetsAt'
            }
        }
    }

    # Compatibility with pre-tray /api/status. These fields are remaining
    # percentages and their names explicitly identify the window duration.
    $quota = Get-PropertyValue $Account 'quota'
    if ($null -eq $quota) { return $null }
    if ($DurationMinutes -eq 300) {
        $remaining = ConvertTo-NullablePercentage (Get-PropertyValue $quota 'unified5h')
        $reset = Get-PropertyValue $quota 'unified5hReset'
    } else {
        $remaining = ConvertTo-NullablePercentage (Get-PropertyValue $quota 'unified7d')
        $reset = Get-PropertyValue $quota 'unified7dReset'
    }
    if ($null -eq $remaining -and $null -eq $reset) { return $null }
    return [pscustomobject]@{
        UsedPercent = if ($null -eq $remaining) { $null } else { 100.0 - $remaining }
        ResetsAt = $reset
    }
}

function ConvertTo-TrayAccounts {
    param($Status)
    $rawAccounts = @(Get-PropertyValue $Status 'accounts')
    $result = @()
    foreach ($number in 1..$AccountCount) {
        $expectedName = "Codex $number"
        $account = $rawAccounts | Where-Object { (Get-PropertyValue $_ 'name') -eq $expectedName } | Select-Object -First 1
        $plan = Get-PropertyValue $account 'plan'
        if ([string]::IsNullOrWhiteSpace([string]$plan)) { $plan = $null }
        $result += [pscustomobject]@{
            Number = $number
            Name = $expectedName
            Plan = $plan
            FiveHour = Get-DurationWindow $account 300
            Weekly = Get-DurationWindow $account 10080
        }
    }
    return $result
}

function Get-Status {
    Assert-LocalUrl -Value $StatusUrl -RequiredPath '/api/status'
    return Invoke-RestMethod -Uri $StatusUrl -Method Get -TimeoutSec 3
}

function Get-UsedPercent {
    param($Window)
    if ($null -eq $Window) { return $null }
    return ConvertTo-NullablePercentage (Get-PropertyValue $Window 'UsedPercent')
}

function Get-RemainingPercent {
    param($Window)
    if ($null -eq $Window) { return $null }
    $used = ConvertTo-NullablePercentage (Get-PropertyValue $Window 'UsedPercent')
    if ($null -eq $used) { return $null }
    $rem = 100.0 - $used
    if ($rem -lt 0.0) { return 0.0 }
    if ($rem -gt 100.0) { return 100.0 }
    return $rem
}

function New-QuotaIconBitmap {
    param(
        [ValidateRange(1, 4)][int]$AccountNumber,
        $WeeklyUsed,
        $FiveHourUsed
    )

    $bitmap = New-Object Drawing.Bitmap 64, 64
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.Clear([Drawing.Color]::Transparent)

    $background = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 18, 18, 22))
    $graphics.FillEllipse($background, 1, 1, 62, 62)

    $wUsed = ConvertTo-NullablePercentage $WeeklyUsed
    $fUsed = ConvertTo-NullablePercentage $FiveHourUsed
    $wRem = if ($null -eq $wUsed) { $null } else { [Math]::Max(0.0, [Math]::Min(100.0, 100.0 - $wUsed)) }
    $fRem = if ($null -eq $fUsed) { $null } else { [Math]::Max(0.0, [Math]::Min(100.0, 100.0 - $fUsed)) }

    # Track rings for visual structure
    $outerTrackPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(50, 255, 255, 255)), 5.5
    $innerTrackPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(40, 255, 255, 255)), 4.5
    $graphics.DrawEllipse($outerTrackPen, 3.5, 3.5, 57, 57)
    $graphics.DrawEllipse($innerTrackPen, 11.5, 11.5, 41, 41)

    # Outer Red Ring: Weekly Remaining % (주간 잔여율)
    if ($null -ne $wRem) {
        $weeklyPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(255, 239, 68, 68)), 5.5
        $sweepWeekly = [float](360.0 * $wRem / 100.0)
        if ($sweepWeekly -gt 0) {
            $graphics.DrawArc($weeklyPen, 3.5, 3.5, 57, 57, -90, $sweepWeekly)
        }
        $weeklyPen.Dispose()
    }

    # Inner Semi-transparent Yellow Ring: 5-Hour Remaining % (5시간 잔여율)
    if ($null -ne $fRem) {
        $fiveHourPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(180, 250, 204, 21)), 4.5
        $sweepFiveHour = [float](360.0 * $fRem / 100.0)
        if ($sweepFiveHour -gt 0) {
            $graphics.DrawArc($fiveHourPen, 11.5, 11.5, 41, 41, -90, $sweepFiveHour)
        }
        $fiveHourPen.Dispose()
    }

    # Central OpenAI / Codex knot logo (centered at 32, 32)
    $logoPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(245, 255, 255, 255)), 3.2
    $logoPen.StartCap = [Drawing.Drawing2D.LineCap]::Round
    $logoPen.EndCap = [Drawing.Drawing2D.LineCap]::Round
    foreach ($angle in 0, 60, 120, 180, 240, 300) {
        $state = $graphics.Save()
        $graphics.TranslateTransform(32, 32)
        $graphics.RotateTransform($angle)
        $graphics.DrawArc($logoPen, -4, -11, 8, 17, 205, 230)
        $graphics.Restore($state)
    }

    # Badge Number (1 / 2 / 3) top-right
    $badgeBg = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 245, 245, 245))
    $badgeBorderPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(255, 24, 24, 27)), 1.5
    $graphics.FillEllipse($badgeBg, 42, 2, 20, 20)
    $graphics.DrawEllipse($badgeBorderPen, 42, 2, 20, 20)

    $numberBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 24, 24, 27))
    $numberFont = New-Object Drawing.Font 'Segoe UI', 12, ([Drawing.FontStyle]::Bold), ([Drawing.GraphicsUnit]::Pixel)
    $numberFormat = New-Object Drawing.StringFormat
    $numberFormat.Alignment = [Drawing.StringAlignment]::Center
    $numberFormat.LineAlignment = [Drawing.StringAlignment]::Center
    $graphics.DrawString([string]$AccountNumber, $numberFont, $numberBrush, (New-Object Drawing.RectangleF 42, 2, 20, 20), $numberFormat)

    foreach ($item in @($background, $outerTrackPen, $innerTrackPen, $logoPen, $badgeBg, $badgeBorderPen, $numberBrush, $numberFont, $numberFormat)) {
        $item.Dispose()
    }
    $graphics.Dispose()
    return $bitmap
}

function ConvertTo-Icon {
    param([Drawing.Bitmap]$Bitmap)
    $handle = $Bitmap.GetHicon()
    try {
        $temporary = [Drawing.Icon]::FromHandle($handle)
        return [Drawing.Icon]$temporary.Clone()
    } finally {
        [void][QuotaWidget.NativeMethods]::DestroyIcon($handle)
    }
}

function Format-Percentage {
    param($Value)
    $number = ConvertTo-NullablePercentage $Value
    if ($null -eq $number) { return 'unavailable' }
    return $number.ToString('0.###', [Globalization.CultureInfo]::InvariantCulture) + '%'
}

function Format-ResetCompact {
    param($Value)
    if ([string]::IsNullOrWhiteSpace([string]$Value)) { return 'reset?' }
    $timestamp = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse([string]$Value, [ref]$timestamp)) { return 'reset?' }
    return $timestamp.ToUniversalTime().ToString('MMddTHHmmssZ', [Globalization.CultureInfo]::InvariantCulture)
}

function Format-WindowCompact {
    param([string]$Label, $Window)
    if ($null -eq $Window) { return "$Label unavailable" }
    $used = Format-Percentage (Get-PropertyValue $Window 'UsedPercent')
    if ($used -eq 'unavailable') { return "$Label unavailable" }
    return "$Label$used@$(Format-ResetCompact (Get-PropertyValue $Window 'ResetsAt'))"
}

function Format-WindowDetail {
    param([string]$Label, $Window)
    if ($null -eq $Window) { return "$Label usage unavailable" }
    $used = Format-Percentage (Get-PropertyValue $Window 'UsedPercent')
    $reset = Get-PropertyValue $Window 'ResetsAt'
    if ([string]::IsNullOrWhiteSpace([string]$reset)) { $reset = 'reset unavailable' }
    return "$Label used $used; reset $reset"
}

function Format-Tooltip {
    param($Account)
    $wRem = Get-RemainingPercent $Account.Weekly
    $fRem = Get-RemainingPercent $Account.FiveHour

    if ($null -ne $wRem -and $null -ne $fRem) {
        $text = "Codex $($Account.Number) | 주간 $([int][Math]::Round($wRem))% · 5시간 $([int][Math]::Round($fRem))% 남음"
    } elseif ($null -ne $wRem -and $null -eq $fRem) {
        $text = "Codex $($Account.Number) | 주간 $([int][Math]::Round($wRem))% 남음 · 5시간 미제공"
    } elseif ($null -eq $wRem -and $null -ne $fRem) {
        $text = "Codex $($Account.Number) | 주간 미제공 · 5시간 $([int][Math]::Round($fRem))% 남음"
    } else {
        $text = "Codex $($Account.Number) | 주간 미제공 · 5시간 미제공"
    }

    if ($text.Length -gt 63) {
        return $text.Substring(0, 63)
    }
    return $text
}

function Write-Preview {
    param([string]$Path, [array]$Accounts)
    $canvas = New-Object Drawing.Bitmap 660, 160
    $graphics = [Drawing.Graphics]::FromImage($canvas)
    $graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.Clear([Drawing.Color]::FromArgb(255, 15, 23, 42))
    $titleBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::White)
    $mutedBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 148, 163, 184))
    $titleFont = New-Object Drawing.Font 'Segoe UI', 13, ([Drawing.FontStyle]::Bold), ([Drawing.GraphicsUnit]::Pixel)
    $metaFont = New-Object Drawing.Font 'Segoe UI', 10, ([Drawing.FontStyle]::Regular), ([Drawing.GraphicsUnit]::Pixel)

    for ($index = 0; $index -lt $Accounts.Count; $index++) {
        $account = $Accounts[$index]
        $x = 20 + ($index * 210)
        $iconBitmap = New-QuotaIconBitmap -AccountNumber $account.Number -WeeklyUsed (Get-UsedPercent $account.Weekly) -FiveHourUsed (Get-UsedPercent $account.FiveHour)
        $graphics.DrawImage($iconBitmap, $x, 16, 64, 64)
        $iconBitmap.Dispose()
        $graphics.DrawString($account.Name, $titleFont, $titleBrush, $x, 86)
        $graphics.DrawString((Format-WindowDetail '5h' $account.FiveHour), $metaFont, $mutedBrush, $x, 108)
        $graphics.DrawString((Format-WindowDetail '7d' $account.Weekly), $metaFont, $mutedBrush, $x, 126)
    }

    $directory = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Path))
    if (-not [IO.Directory]::Exists($directory)) { [void][IO.Directory]::CreateDirectory($directory) }
    $canvas.Save([IO.Path]::GetFullPath($Path), [Drawing.Imaging.ImageFormat]::Png)
    foreach ($item in @($titleBrush, $mutedBrush, $titleFont, $metaFont)) { $item.Dispose() }
    $graphics.Dispose()
    $canvas.Dispose()
}

Assert-LocalUrl -Value $DashboardUrl

if ($RenderPreview) {
    try {
        $previewStatus = Get-Status
    } catch {
        $previewStatus = [pscustomobject]@{ accounts = @() }
    }
    $previewAccounts = @(ConvertTo-TrayAccounts $previewStatus)
    Write-Preview -Path $RenderPreview -Accounts $previewAccounts
    $redacted = $previewAccounts | ForEach-Object {
        [pscustomobject]@{
            account = $_.Name
            plan = if ($null -eq $_.Plan) { 'not provided' } else { $_.Plan }
            windows = @(
                [pscustomobject]@{ windowDurationMins = 300; usedPercent = Get-UsedPercent $_.FiveHour; resetsAt = Get-PropertyValue $_.FiveHour 'ResetsAt' },
                [pscustomobject]@{ windowDurationMins = 10080; usedPercent = Get-UsedPercent $_.Weekly; resetsAt = Get-PropertyValue $_.Weekly 'ResetsAt' }
            )
        }
    }
    Write-Output ("PREVIEW_WRITTEN " + [IO.Path]::GetFullPath($RenderPreview))
    Write-Output 'REDACTED_WINDOW_META'
    Write-Output ($redacted | ConvertTo-Json -Depth 5)
    exit 0
}

$script:trayEntries = @()
$script:timer = $null

function Update-TrayIcons {
    try {
        $accounts = @(ConvertTo-TrayAccounts (Get-Status))
    } catch {
        $accounts = @(ConvertTo-TrayAccounts ([pscustomobject]@{ accounts = @() }))
    }

    foreach ($entry in $script:trayEntries) {
        $account = $accounts[$entry.Number - 1]
        $bitmap = New-QuotaIconBitmap -AccountNumber $entry.Number -WeeklyUsed (Get-UsedPercent $account.Weekly) -FiveHourUsed (Get-UsedPercent $account.FiveHour)
        $newIcon = ConvertTo-Icon $bitmap
        $bitmap.Dispose()
        $oldIcon = $entry.NotifyIcon.Icon
        $entry.NotifyIcon.Icon = $newIcon
        if ($null -ne $oldIcon) { $oldIcon.Dispose() }
        $entry.NotifyIcon.Text = Format-Tooltip $account
        $entry.PlanItem.Text = 'Plan: ' + $(if ($null -eq $account.Plan) { 'not provided' } else { $account.Plan })
        $entry.FiveHourItem.Text = Format-WindowDetail '5h' $account.FiveHour
        $entry.WeeklyItem.Text = Format-WindowDetail '7d' $account.Weekly
        $entry.NotifyIcon.Visible = $true
    }
}

try {
    foreach ($number in 1..$AccountCount) {
        $menu = New-Object Windows.Forms.ContextMenuStrip
        $heading = $menu.Items.Add("Codex $number")
        $heading.Enabled = $false
        $planItem = $menu.Items.Add('Plan: not provided')
        $planItem.Enabled = $false
        $fiveHourItem = $menu.Items.Add('5h usage unavailable')
        $fiveHourItem.Enabled = $false
        $weeklyItem = $menu.Items.Add('7d usage unavailable')
        $weeklyItem.Enabled = $false
        [void]$menu.Items.Add((New-Object Windows.Forms.ToolStripSeparator))
        $openItem = $menu.Items.Add('Open dashboard')
        $exitItem = $menu.Items.Add('Exit all quota icons')
        $openItem.add_Click({ Start-Process -FilePath $DashboardUrl })
        $exitItem.add_Click({ [Windows.Forms.Application]::ExitThread() })

        $notifyIcon = New-Object Windows.Forms.NotifyIcon
        $notifyIcon.ContextMenuStrip = $menu
        $notifyIcon.add_MouseClick({
            param($sender, $eventArgs)
            if ($eventArgs.Button -eq [Windows.Forms.MouseButtons]::Left) {
                Start-Process -FilePath $DashboardUrl
            }
        })
        $script:trayEntries += [pscustomobject]@{
            Number = $number
            NotifyIcon = $notifyIcon
            Menu = $menu
            PlanItem = $planItem
            FiveHourItem = $fiveHourItem
            WeeklyItem = $weeklyItem
        }
    }

    Update-TrayIcons
    $script:timer = New-Object Windows.Forms.Timer
    $script:timer.Interval = $RefreshSeconds * 1000
    $script:timer.add_Tick({ Update-TrayIcons })
    $script:timer.Start()
    [Windows.Forms.Application]::Run()
} finally {
    if ($null -ne $script:timer) {
        $script:timer.Stop()
        $script:timer.Dispose()
    }
    foreach ($entry in $script:trayEntries) {
        $entry.NotifyIcon.Visible = $false
        if ($null -ne $entry.NotifyIcon.Icon) { $entry.NotifyIcon.Icon.Dispose() }
        $entry.NotifyIcon.Dispose()
        $entry.Menu.Dispose()
    }
}
