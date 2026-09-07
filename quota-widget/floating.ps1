# Assumptions (explicit, per AA Coder Charter):
# - quota-widget/tray.ps1 does not exist in this worktree (only on an unmerged sibling branch);
#   its API/logo drawing logic was read there for reuse and is reimplemented here standalone,
#   without modifying or creating tray.ps1.
# - "Existing files must not be modified" is honored: only this new file and docs/quota-widget.md change.
# - Server contract (GET /api/status) is unchanged from quota-widget/server.mjs.
[CmdletBinding()]
param(
    [string]$StatusUrl = 'http://127.0.0.1:3470/api/status',
    [string]$DashboardUrl = 'http://127.0.0.1:3470/',
    [ValidateRange(2, 3600)]
    [int]$RefreshSeconds = 10,
    [string]$PreviewPath,
    [Nullable[int]]$Left,
    [Nullable[int]]$Top
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
namespace QuotaFloatingWidget {
    public static class NativeMethods {
        [DllImport(`"user32.dll`")]
        public static extern bool SetProcessDPIAware();
    }
}
"@

try { [void][QuotaFloatingWidget.NativeMethods]::SetProcessDPIAware() } catch { }

# ---------------------------------------------------------------------------
# Status fetch + normalization (mirrors quota-widget/tray.ps1's contract with
# quota-widget/server.mjs's /api/status; duplicated here since tray.ps1 is not
# present in this worktree)
# ---------------------------------------------------------------------------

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

function ConvertTo-WidgetAccounts {
    param($Status)
    $rawAccounts = @(Get-PropertyValue $Status 'accounts')
    $result = @()
    foreach ($number in 1..3) {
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
    try {
        return Invoke-RestMethod -Uri $StatusUrl -Method Get -TimeoutSec 3
    } catch {
        return $null
    }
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

function Format-Percentage {
    param($Value)
    $number = ConvertTo-NullablePercentage $Value
    if ($null -eq $number) { return 'unavailable' }
    return $number.ToString('0.###', [Globalization.CultureInfo]::InvariantCulture) + '%'
}

function Format-WindowDetail {
    param([string]$Label, $Window)
    if ($null -eq $Window) { return "$Label usage unavailable" }
    $used = Format-Percentage (Get-PropertyValue $Window 'UsedPercent')
    $reset = Get-PropertyValue $Window 'ResetsAt'
    if ([string]::IsNullOrWhiteSpace([string]$reset)) { $reset = 'reset unavailable' }
    return "$Label used $used; reset $reset"
}

function Format-ResetLocal {
    param($ResetsAt)
    if ([string]::IsNullOrWhiteSpace([string]$ResetsAt)) { return '리셋 시각 알 수 없음' }
    $dto = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse(
        [string]$ResetsAt,
        [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::None,
        [ref]$dto
    )) { return '리셋 시각 알 수 없음' }
    $local = $dto.ToLocalTime()
    $iso = $local.ToString('yyyy-MM-ddTHH:mm:sszzz', [Globalization.CultureInfo]::InvariantCulture)
    return "$iso (unix $($dto.ToUnixTimeSeconds())s)"
}

function Format-RemainLabel {
    param([string]$WindowName, $Window)
    $rem = Get-RemainingPercent $Window
    if ($null -eq $rem) { return "$WindowName 잔여 알 수 없음" }
    $resetText = Format-ResetLocal (Get-PropertyValue $Window 'ResetsAt')
    return "$WindowName 잔여 $([int][Math]::Round($rem))% (리셋: $resetText)"
}

function Format-Tooltip {
    param($Account)
    $weeklyLine = Format-RemainLabel '주간' $Account.Weekly
    $fiveHourLine = Format-RemainLabel '5시간' $Account.FiveHour
    return "Codex $($Account.Number)`n$weeklyLine`n$fiveHourLine"
}

# ---------------------------------------------------------------------------
# Icon rendering: 64px master canvas (weekly=red outer ring, 5h=translucent
# yellow inner ring, centered Codex knot logo, numbered badge), scaled down to
# the widget's ~52px display size. A window with no data at all (both rings
# unavailable, e.g. upstream unreachable) renders grey/"unknown" rather than
# 0%, per spec.
# ---------------------------------------------------------------------------

function New-QuotaIconBitmap {
    param(
        [ValidateRange(1, 3)][int]$AccountNumber,
        $WeeklyUsed,
        $FiveHourUsed
    )

    $bitmap = New-Object Drawing.Bitmap 64, 64
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.Clear([Drawing.Color]::Transparent)

    $wUsed = ConvertTo-NullablePercentage $WeeklyUsed
    $fUsed = ConvertTo-NullablePercentage $FiveHourUsed
    $wRem = if ($null -eq $wUsed) { $null } else { [Math]::Max(0.0, [Math]::Min(100.0, 100.0 - $wUsed)) }
    $fRem = if ($null -eq $fUsed) { $null } else { [Math]::Max(0.0, [Math]::Min(100.0, 100.0 - $fUsed)) }
    $isUnknown = ($null -eq $wRem) -and ($null -eq $fRem)

    $backgroundColor = if ($isUnknown) { [Drawing.Color]::FromArgb(255, 60, 60, 64) } else { [Drawing.Color]::FromArgb(255, 18, 18, 22) }
    $background = New-Object Drawing.SolidBrush $backgroundColor
    $graphics.FillEllipse($background, 1, 1, 62, 62)

    $outerTrackPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(50, 255, 255, 255)), 5.5
    $innerTrackPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(40, 255, 255, 255)), 4.5
    $graphics.DrawEllipse($outerTrackPen, 3.5, 3.5, 57, 57)
    $graphics.DrawEllipse($innerTrackPen, 11.5, 11.5, 41, 41)

    if ($null -ne $wRem) {
        $weeklyPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(255, 239, 68, 68)), 5.5
        $sweepWeekly = [float](360.0 * $wRem / 100.0)
        if ($sweepWeekly -gt 0) {
            $graphics.DrawArc($weeklyPen, 3.5, 3.5, 57, 57, -90, $sweepWeekly)
        }
        $weeklyPen.Dispose()
    }

    if ($null -ne $fRem) {
        $fiveHourPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(180, 250, 204, 21)), 4.5
        $sweepFiveHour = [float](360.0 * $fRem / 100.0)
        if ($sweepFiveHour -gt 0) {
            $graphics.DrawArc($fiveHourPen, 11.5, 11.5, 41, 41, -90, $sweepFiveHour)
        }
        $fiveHourPen.Dispose()
    }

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

function New-ScaledQuotaIconBitmap {
    param(
        [ValidateRange(1, 3)][int]$AccountNumber,
        $WeeklyUsed,
        $FiveHourUsed,
        [int]$Size = 52
    )
    $master = New-QuotaIconBitmap -AccountNumber $AccountNumber -WeeklyUsed $WeeklyUsed -FiveHourUsed $FiveHourUsed
    $scaled = New-Object Drawing.Bitmap $Size, $Size
    $g = [Drawing.Graphics]::FromImage($scaled)
    $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.Clear([Drawing.Color]::Transparent)
    $g.DrawImage($master, 0, 0, $Size, $Size)
    $g.Dispose()
    $master.Dispose()
    return $scaled
}

# ---------------------------------------------------------------------------
# -PreviewPath: render the 3 circles to a PNG and exit without opening the UI
# ---------------------------------------------------------------------------

if ($PreviewPath) {
    $status = Get-Status
    $accounts = @(ConvertTo-WidgetAccounts $status)

    $iconSize = 52
    $gap = 12
    $padding = 10
    $canvasWidth = $padding * 2 + $iconSize * 3 + $gap * 2
    $canvasHeight = $padding * 2 + $iconSize
    $canvas = New-Object Drawing.Bitmap $canvasWidth, $canvasHeight
    $g = [Drawing.Graphics]::FromImage($canvas)
    $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([Drawing.Color]::FromArgb(255, 32, 32, 36))

    for ($i = 0; $i -lt $accounts.Count; $i++) {
        $account = $accounts[$i]
        $x = $padding + $i * ($iconSize + $gap)
        $icon = New-ScaledQuotaIconBitmap -AccountNumber $account.Number -WeeklyUsed (Get-UsedPercent $account.Weekly) -FiveHourUsed (Get-UsedPercent $account.FiveHour) -Size $iconSize
        $g.DrawImage($icon, $x, $padding, $iconSize, $iconSize)
        $icon.Dispose()
    }

    $directory = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($PreviewPath))
    if (-not [IO.Directory]::Exists($directory)) { [void][IO.Directory]::CreateDirectory($directory) }
    $canvas.Save([IO.Path]::GetFullPath($PreviewPath), [Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $canvas.Dispose()
    Write-Output ("PREVIEW_WRITTEN " + [IO.Path]::GetFullPath($PreviewPath))
    exit 0
}

# ---------------------------------------------------------------------------
# Single-instance guard
# ---------------------------------------------------------------------------

$createdNewMutex = $false
$mutex = New-Object Threading.Mutex($true, 'Local\QuotaWidgetFloating', [ref]$createdNewMutex)
if (-not $createdNewMutex) {
    Write-Output 'Quota floating widget is already running.'
    exit 0
}

# ---------------------------------------------------------------------------
# Floating borderless always-on-top widget
# ---------------------------------------------------------------------------

Assert-LocalUrl -Value $DashboardUrl

$iconSize = 52
$gap = 10
$padding = 8
$formWidth = $padding * 2 + $iconSize * 3 + $gap * 2
$formHeight = $padding * 2 + $iconSize

$form = New-Object Windows.Forms.Form
$form.FormBorderStyle = [Windows.Forms.FormBorderStyle]::None
$form.ShowInTaskbar = $false
$form.TopMost = $true
$form.StartPosition = [Windows.Forms.FormStartPosition]::Manual
$form.Size = New-Object Drawing.Size $formWidth, $formHeight
$form.BackColor = [Drawing.Color]::FromArgb(255, 0, 255, 0)
$form.TransparencyKey = [Drawing.Color]::FromArgb(255, 0, 255, 0)

$form.Text = 'Codex Quota Widget'

$workingArea = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$defaultLeft = $workingArea.Right - $formWidth - 160
$defaultTop = $workingArea.Bottom - $formHeight - 8
$initialLeft = if ($null -ne $Left) { $Left } else { $defaultLeft }
$initialTop = if ($null -ne $Top) { $Top } else { $defaultTop }
$form.Location = New-Object Drawing.Point $initialLeft, $initialTop

$contextMenu = New-Object Windows.Forms.ContextMenuStrip
$openItem = $contextMenu.Items.Add('Open dashboard')
$exitItem = $contextMenu.Items.Add('Exit')
$openItem.add_Click({ Start-Process -FilePath $DashboardUrl })
$exitItem.add_Click({ [Windows.Forms.Application]::ExitThread() })
$form.ContextMenuStrip = $contextMenu

$toolTip = New-Object Windows.Forms.ToolTip
$toolTip.AutoPopDelay = 8000
$toolTip.InitialDelay = 300
$toolTip.ReshowDelay = 100

$script:dragging = $false
$script:dragStart = New-Object Drawing.Point 0, 0

$dragMouseDown = {
    param($sender, $eventArgs)
    if ($eventArgs.Button -eq [Windows.Forms.MouseButtons]::Left) {
        $script:dragging = $true
        $script:dragStart = New-Object Drawing.Point $eventArgs.X, $eventArgs.Y
    }
}
$dragMouseMove = {
    param($sender, $eventArgs)
    if ($script:dragging) {
        $newLocation = $form.Location
        $newLocation.X += ($eventArgs.X - $script:dragStart.X)
        $newLocation.Y += ($eventArgs.Y - $script:dragStart.Y)
        $form.Location = $newLocation
    }
}
$dragMouseUp = {
    param($sender, $eventArgs)
    $script:dragging = $false
}

$form.add_MouseDown($dragMouseDown)
$form.add_MouseMove($dragMouseMove)
$form.add_MouseUp($dragMouseUp)

$script:pictureBoxes = @()
for ($i = 0; $i -lt 3; $i++) {
    $number = $i + 1
    $pictureBox = New-Object Windows.Forms.PictureBox
    $pictureBox.Size = New-Object Drawing.Size $iconSize, $iconSize
    $pictureBox.Location = New-Object Drawing.Point ($padding + $i * ($iconSize + $gap)), $padding
    $pictureBox.SizeMode = [Windows.Forms.PictureBoxSizeMode]::StretchImage
    $pictureBox.BackColor = [Drawing.Color]::Transparent
    $pictureBox.ContextMenuStrip = $contextMenu
    $pictureBox.add_MouseDown($dragMouseDown)
    $pictureBox.add_MouseMove($dragMouseMove)
    $pictureBox.add_MouseUp($dragMouseUp)
    $form.Controls.Add($pictureBox)
    $script:pictureBoxes += [pscustomobject]@{ Number = $number; PictureBox = $pictureBox }
}

function Update-WidgetIcons {
    $status = Get-Status
    $accounts = @(ConvertTo-WidgetAccounts $status)
    foreach ($entry in $script:pictureBoxes) {
        $account = $accounts[$entry.Number - 1]
        $bitmap = New-ScaledQuotaIconBitmap -AccountNumber $entry.Number -WeeklyUsed (Get-UsedPercent $account.Weekly) -FiveHourUsed (Get-UsedPercent $account.FiveHour) -Size $iconSize
        $oldImage = $entry.PictureBox.Image
        $entry.PictureBox.Image = $bitmap
        if ($null -ne $oldImage) { $oldImage.Dispose() }
        $toolTip.SetToolTip($entry.PictureBox, (Format-Tooltip $account))
    }
}

Update-WidgetIcons
$timer = New-Object Windows.Forms.Timer
$timer.Interval = $RefreshSeconds * 1000
$timer.add_Tick({ Update-WidgetIcons })
$timer.Start()

try {
    [Windows.Forms.Application]::Run($form)
} finally {
    $timer.Stop()
    $timer.Dispose()
    foreach ($entry in $script:pictureBoxes) {
        if ($null -ne $entry.PictureBox.Image) { $entry.PictureBox.Image.Dispose() }
    }
    $form.Dispose()
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}