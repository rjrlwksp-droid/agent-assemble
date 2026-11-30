# Assumptions (explicit, per AA Coder Charter):
# - A status response is authoritative for account membership only when ok is true and accounts is an array.
# - Failed or malformed status responses retain the last known membership but render its quota unavailable.
[CmdletBinding()]
param(
    [string]$StatusUrl = 'http://127.0.0.1:3470/api/status',
    [string]$DashboardUrl = 'http://127.0.0.1:3470/',
    [ValidateRange(2, 3600)]
    [int]$RefreshSeconds = 10,
    [string]$PreviewPath,
    [Nullable[int]]$Left,
    [Nullable[int]]$Top,
    [ValidateSet('Auto', 'Bar', 'Circle')]
    [string]$LayoutMode = 'Auto'
)

Add-Type -AssemblyName System.Net.Http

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
    if (-not (Test-AuthoritativeStatus $Status)) { return @() }
    $result = @()
    $seen = @{}

    $antigravity = Get-PropertyValue $Status 'antigravity'
    if ($null -ne $antigravity) {
        foreach ($pool in @(Get-PropertyValue $antigravity 'pools')) {
            if ($null -eq $pool) { continue }
            $poolId = [string](Get-PropertyValue $pool 'accountId')
            if ([string]::IsNullOrWhiteSpace($poolId) -or $seen.ContainsKey($poolId)) { continue }
            $seen[$poolId] = $true
            $poolName = [string](Get-PropertyValue $pool 'name')
            $badge = [string](Get-PropertyValue $pool 'badge')
            if ([string]::IsNullOrWhiteSpace($badge)) {
                $badge = if ($poolId -match 'claude') { 'C' } else { 'G' }
            }
            $subtitle = [string](Get-PropertyValue $pool 'subtitle')
            if ([string]::IsNullOrWhiteSpace($subtitle)) {
                $subtitle = if ($poolId -match 'claude') { 'Opus 5.5' } else { 'Hydrogen' }
            }
            $btnText = $subtitle
            $shortName = if (-not [string]::IsNullOrWhiteSpace($poolName)) {
                $poolName
            } elseif ($poolId -match 'claude') {
                'AGY Cla'
            } else {
                'AGY Gem'
            }
            $result += [pscustomobject]@{
                Number = 0
                BadgeText = $badge
                Vendor = 'antigravity'
                IsAntigravity = $true
                ButtonText = $btnText
                SubText = $subtitle
                AccountId = $poolId
                Name = $shortName
                Plan = $null
                FiveHour = Get-DurationWindow $pool 300
                Weekly = Get-DurationWindow $pool 10080
                Reserve = $null
            }
        }
    }

    $rawAccounts = @(Get-PropertyValue $Status 'accounts')
    foreach ($account in $rawAccounts) {
        $accountId = [string](Get-PropertyValue $account 'accountId')
        $name = [string](Get-PropertyValue $account 'name')
        $numberText = $null
        if ($accountId -match '(?i)^codex-(\d+)$') { $numberText = $Matches[1] }
        elseif ($name -match '(?i)^Codex\s+(\d+)$') { $numberText = $Matches[1] }
        $number = 0
        if ($null -eq $numberText -or -not [int]::TryParse($numberText, [ref]$number) -or $number -lt 1) { continue }
        if ([string]::IsNullOrWhiteSpace($accountId)) { $accountId = "codex-$number" }
        if ($seen.ContainsKey($accountId)) { continue }
        $seen[$accountId] = $true
        $plan = Get-PropertyValue $account 'plan'
        if ([string]::IsNullOrWhiteSpace([string]$plan)) { $plan = $null }
        $result += [pscustomobject]@{
            Number = $number
            BadgeText = [string]$number
            Vendor = 'codex'
            IsAntigravity = $false
            ButtonText = $null
            SubText = $null
            AccountId = $accountId
            Name = if ([string]::IsNullOrWhiteSpace($name)) { "Codex $number" } else { $name }
            Plan = $plan
            FiveHour = Get-DurationWindow $account 300
            Weekly = Get-DurationWindow $account 10080
            Reserve = Get-PropertyValue (Get-PropertyValue $account pools) reserve
        }
    }
    return $result
}

function Test-AuthoritativeStatus {
    param($Status)
    if ($null -eq $Status -or (Get-PropertyValue $Status 'ok') -ne $true) { return $false }
    $property = $Status.PSObject.Properties['accounts']
    if ($null -eq $property -or $null -eq $property.Value -or $property.Value -is [string]) { return $false }
    return $property.Value -is [System.Array]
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

function Format-Reserve($Pool, [switch]$Brief) {
    $lines = @()
    foreach ($key in @('primary', 'secondary')) {
        $window = Get-PropertyValue $Pool $key
        if ($null -eq $window) { continue }
        $mins = Get-PropertyValue $window 'windowDurationMins'
        if ($null -eq $mins -or $mins -le 0) { continue }
        $duration = if ($mins % 1440 -eq 0) { "$($mins / 1440)d" } elseif ($mins % 60 -eq 0) { "$($mins / 60)h" } else { "${mins}m" }
        $remaining = ConvertTo-NullablePercentage (Get-PropertyValue $window 'remainingPercent')
        $pct = if ($null -eq $remaining) { '?' } else { "${remaining}%" }
        if ($Brief) { $lines += "R ${duration} $pct" } else { $lines += "Reserve ${duration} 잔여 $pct · $(Format-ResetLocal (Get-PropertyValue $window 'resetsAt'))" }
    }
    if (-not $lines.Count) { return 'Reserve ?' }
    return ($lines -join ' / ')
}

function Format-Tooltip {
    param($Account)
    $weeklyLine = Format-RemainLabel '주간' $Account.Weekly
    $fiveHourLine = Format-RemainLabel '5시간' $Account.FiveHour
    $isAgy = [bool](Get-PropertyValue $Account 'IsAntigravity')
    if ($isAgy) {
        $sub = Get-PropertyValue $Account 'SubText'
        return "$($Account.Name)`n$weeklyLine`n$fiveHourLine`n슬롯: $sub (agy 실행 시 갱신)"
    }
    return "Codex $($Account.Number)`n일반 $weeklyLine`n일반 $fiveHourLine`n$(Format-Reserve $Account.Reserve)"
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
        [ValidateRange(0, 2147483647)][int]$AccountNumber = 0,
        $WeeklyUsed,
        $FiveHourUsed,
        [string]$BadgeText = $null,
        [string]$Vendor = 'codex'
    )

    $bitmap = New-Object Drawing.Bitmap 256, 256
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::HighQuality
    $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $graphics.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $graphics.Clear([Drawing.Color]::Transparent)

    $wUsed = ConvertTo-NullablePercentage $WeeklyUsed
    $fUsed = ConvertTo-NullablePercentage $FiveHourUsed
    $wRem = if ($null -eq $wUsed) { $null } else { [Math]::Max(0.0, [Math]::Min(100.0, 100.0 - $wUsed)) }
    $fRem = if ($null -eq $fUsed) { $null } else { [Math]::Max(0.0, [Math]::Min(100.0, 100.0 - $fUsed)) }
    $isUnknown = ($null -eq $wRem) -and ($null -eq $fRem)

    $backgroundColor = if ($isUnknown) { [Drawing.Color]::FromArgb(255, 60, 60, 64) } else { [Drawing.Color]::FromArgb(255, 18, 18, 22) }
    $background = New-Object Drawing.SolidBrush $backgroundColor
    $graphics.FillEllipse($background, 4, 4, 248, 248)

    $outerTrackPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(50, 255, 255, 255)), 22
    $innerTrackPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(40, 255, 255, 255)), 18
    $graphics.DrawEllipse($outerTrackPen, 14, 14, 228, 228)
    $graphics.DrawEllipse($innerTrackPen, 46, 46, 164, 164)

    $outerColor = if ($Vendor -eq 'antigravity') {
        if ($BadgeText -eq 'C') { [Drawing.Color]::FromArgb(255, 192, 132, 252) } else { [Drawing.Color]::FromArgb(255, 56, 189, 248) }
    } else {
        [Drawing.Color]::FromArgb(255, 239, 68, 68)
    }
    $innerColor = if ($Vendor -eq 'antigravity') {
        if ($BadgeText -eq 'C') { [Drawing.Color]::FromArgb(210, 244, 114, 182) } else { [Drawing.Color]::FromArgb(210, 52, 211, 153) }
    } else {
        [Drawing.Color]::FromArgb(180, 250, 204, 21)
    }

    if ($null -ne $wRem) {
        $weeklyPen = New-Object Drawing.Pen $outerColor, 22
        $sweepWeekly = [float](360.0 * $wRem / 100.0)
        if ($sweepWeekly -gt 0) {
            $graphics.DrawArc($weeklyPen, 14, 14, 228, 228, -90, $sweepWeekly)
        }
        $weeklyPen.Dispose()
    }

    if ($null -ne $fRem) {
        $fiveHourPen = New-Object Drawing.Pen $innerColor, 18
        $sweepFiveHour = [float](360.0 * $fRem / 100.0)
        if ($sweepFiveHour -gt 0) {
            $graphics.DrawArc($fiveHourPen, 46, 46, 164, 164, -90, $sweepFiveHour)
        }
        $fiveHourPen.Dispose()
    }

    $logoPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(245, 255, 255, 255)), 12.8
    $logoPen.StartCap = [Drawing.Drawing2D.LineCap]::Round
    $logoPen.EndCap = [Drawing.Drawing2D.LineCap]::Round
    if ($Vendor -eq 'antigravity') {
        $starPoints = @(
            (New-Object Drawing.PointF 128, 76),
            (New-Object Drawing.PointF 144, 112),
            (New-Object Drawing.PointF 180, 128),
            (New-Object Drawing.PointF 144, 144),
            (New-Object Drawing.PointF 128, 180),
            (New-Object Drawing.PointF 112, 144),
            (New-Object Drawing.PointF 76, 128),
            (New-Object Drawing.PointF 112, 112)
        )
        $starBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(235, 255, 255, 255))
        $graphics.FillPolygon($starBrush, $starPoints)
        $starBrush.Dispose()
    } else {
        foreach ($angle in 0, 60, 120, 180, 240, 300) {
            $state = $graphics.Save()
            $graphics.TranslateTransform(128, 128)
            $graphics.RotateTransform($angle)
            $graphics.DrawArc($logoPen, -16, -44, 32, 68, 205, 230)
            $graphics.Restore($state)
        }
    }

    $badgeFillColor = if ($Vendor -eq 'antigravity') {
        if ($BadgeText -eq 'C') { [Drawing.Color]::FromArgb(255, 243, 232, 255) } else { [Drawing.Color]::FromArgb(255, 219, 234, 254) }
    } else {
        [Drawing.Color]::FromArgb(255, 245, 245, 245)
    }
    $badgeTextColor = if ($Vendor -eq 'antigravity') {
        if ($BadgeText -eq 'C') { [Drawing.Color]::FromArgb(255, 107, 33, 168) } else { [Drawing.Color]::FromArgb(255, 29, 78, 216) }
    } else {
        [Drawing.Color]::FromArgb(255, 24, 24, 27)
    }
    $badgeLabel = if ([string]::IsNullOrWhiteSpace($BadgeText)) { [string]$AccountNumber } else { $BadgeText }

    $badgeBg = New-Object Drawing.SolidBrush $badgeFillColor
    $badgeBorderPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(255, 24, 24, 27)), 6.0
    $graphics.FillEllipse($badgeBg, 168, 8, 80, 80)
    $graphics.DrawEllipse($badgeBorderPen, 168, 8, 80, 80)

    $numberBrush = New-Object Drawing.SolidBrush $badgeTextColor
    $numberFont = New-Object Drawing.Font 'Segoe UI', 48, ([Drawing.FontStyle]::Bold), ([Drawing.GraphicsUnit]::Pixel)
    $numberFormat = New-Object Drawing.StringFormat
    $numberFormat.Alignment = [Drawing.StringAlignment]::Center
    $numberFormat.LineAlignment = [Drawing.StringAlignment]::Center
    $graphics.DrawString($badgeLabel, $numberFont, $numberBrush, (New-Object Drawing.RectangleF 168, 8, 80, 80), $numberFormat)

    foreach ($item in @($background, $outerTrackPen, $innerTrackPen, $logoPen, $badgeBg, $badgeBorderPen, $numberBrush, $numberFont, $numberFormat)) {
        $item.Dispose()
    }
    $graphics.Dispose()
    return $bitmap
}

function New-ScaledQuotaIconBitmap {
    param(
        [ValidateRange(0, 2147483647)][int]$AccountNumber = 0,
        $WeeklyUsed,
        $FiveHourUsed,
        [int]$Size = 52,
        [string]$BadgeText = $null,
        [string]$Vendor = 'codex'
    )
    $master = New-QuotaIconBitmap -AccountNumber $AccountNumber -WeeklyUsed $WeeklyUsed -FiveHourUsed $FiveHourUsed -BadgeText $BadgeText -Vendor $Vendor
    $scaled = New-Object Drawing.Bitmap $Size, $Size
    $g = [Drawing.Graphics]::FromImage($scaled)
    $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([Drawing.Color]::Transparent)
    $g.DrawImage($master, 0, 0, $Size, $Size)
    $g.Dispose()
    $master.Dispose()
    return $scaled
}

function Test-UseBarLayout {
    param([array]$Accounts)
    $modeVar = Get-Variable -Name LayoutMode -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    if ([string]::IsNullOrWhiteSpace([string]$modeVar)) {
        $modeVar = Get-Variable -Name LayoutMode -ValueOnly -ErrorAction SilentlyContinue
    }
    $mode = [string]$modeVar
    if ($mode -eq 'Bar') { return $true }
    if ($mode -eq 'Circle') { return $false }
    return (@($Accounts | Where-Object { $null -ne $_ -and [bool](Get-PropertyValue $_ 'IsAntigravity') }).Count -gt 0)
}

function New-QuotaBarBitmap {
    param(
        [string]$Label,
        [string]$BadgeText,
        [string]$Vendor = 'codex',
        [string]$AccountId = '',
        $WeeklyUsed,
        $FiveHourUsed,
        [int]$Width = 224,
        [int]$Height = 24
    )

    $bitmap = New-Object Drawing.Bitmap $Width, $Height
    $g = [Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::ClearTypeGridFit
    $g.Clear([Drawing.Color]::Transparent)

    $wUsed = ConvertTo-NullablePercentage $WeeklyUsed
    $fUsed = ConvertTo-NullablePercentage $FiveHourUsed
    $wRem = if ($null -eq $wUsed) { $null } else { [Math]::Max(0.0, [Math]::Min(100.0, 100.0 - $wUsed)) }
    $fRem = if ($null -eq $fUsed) { $null } else { [Math]::Max(0.0, [Math]::Min(100.0, 100.0 - $fUsed)) }
    $isUnknown = ($null -eq $wRem) -and ($null -eq $fRem)

    $bgColor = if ($isUnknown) { [Drawing.Color]::FromArgb(255, 28, 30, 38) } else { [Drawing.Color]::FromArgb(255, 18, 20, 28) }
    $bgBrush = New-Object Drawing.SolidBrush $bgColor
    $borderPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(255, 48, 54, 72)), 1
    $g.FillRectangle($bgBrush, 0, 0, $Width - 1, $Height - 1)
    $g.DrawRectangle($borderPen, 0, 0, $Width - 1, $Height - 1)

    $isClaude = ($Vendor -eq 'antigravity') -and ($BadgeText -match '^C' -or $AccountId -match 'claude')
    $isGemini = ($Vendor -eq 'antigravity') -and (-not $isClaude)

    $badgeFill = if ($isClaude) {
        [Drawing.Color]::FromArgb(255, 59, 28, 92)
    } elseif ($isGemini) {
        [Drawing.Color]::FromArgb(255, 14, 52, 82)
    } else {
        [Drawing.Color]::FromArgb(255, 51, 65, 85)
    }
    $badgeFore = if ($isClaude) {
        [Drawing.Color]::FromArgb(255, 216, 180, 254)
    } elseif ($isGemini) {
        [Drawing.Color]::FromArgb(255, 125, 211, 252)
    } else {
        [Drawing.Color]::FromArgb(255, 248, 250, 252)
    }
    $weeklyColor = if ($isClaude) {
        [Drawing.Color]::FromArgb(255, 192, 132, 252)
    } elseif ($isGemini) {
        [Drawing.Color]::FromArgb(255, 56, 189, 248)
    } else {
        [Drawing.Color]::FromArgb(255, 239, 68, 68)
    }
    $fiveColor = if ($isClaude) {
        [Drawing.Color]::FromArgb(255, 244, 114, 182)
    } elseif ($isGemini) {
        [Drawing.Color]::FromArgb(255, 52, 211, 153)
    } else {
        [Drawing.Color]::FromArgb(255, 250, 204, 21)
    }

    $badgeBrush = New-Object Drawing.SolidBrush $badgeFill
    $badgeTextBrush = New-Object Drawing.SolidBrush $badgeFore
    $badgeFont = New-Object Drawing.Font 'Segoe UI', 7.5, ([Drawing.FontStyle]::Bold)
    $centerFmt = New-Object Drawing.StringFormat
    $centerFmt.Alignment = [Drawing.StringAlignment]::Center
    $centerFmt.LineAlignment = [Drawing.StringAlignment]::Center
    $g.FillRectangle($badgeBrush, 4, 3, 24, $Height - 6)
    $badgeTextVal = if ([string]::IsNullOrWhiteSpace($BadgeText)) { '?' } else { $BadgeText }
    $g.DrawString($badgeTextVal, $badgeFont, $badgeTextBrush, (New-Object Drawing.RectangleF 4, 3, 24, ($Height - 6)), $centerFmt)

    $labelFont = New-Object Drawing.Font 'Segoe UI', 7.5, ([Drawing.FontStyle]::Bold)
    $labelBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 226, 232, 240))
    $leftFmt = New-Object Drawing.StringFormat
    $leftFmt.Alignment = [Drawing.StringAlignment]::Near
    $leftFmt.LineAlignment = [Drawing.StringAlignment]::Center
    $leftFmt.FormatFlags = [Drawing.StringFormatFlags]::NoWrap
    $g.DrawString($Label, $labelFont, $labelBrush, (New-Object Drawing.RectangleF 31, 0, 56, $Height), $leftFmt)

    $trackX = 88
    $trackW = 78
    $trackBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(55, 255, 255, 255))
    $wBrush = New-Object Drawing.SolidBrush $weeklyColor
    $fBrush = New-Object Drawing.SolidBrush $fiveColor

    $g.FillRectangle($trackBrush, $trackX, 5, $trackW, 5)
    $g.FillRectangle($trackBrush, $trackX, 14, $trackW, 5)
    if ($null -ne $wRem -and $wRem -gt 0) {
        $g.FillRectangle($wBrush, $trackX, 5, [Math]::Max(2, [int][Math]::Round($trackW * $wRem / 100.0)), 5)
    }
    if ($null -ne $fRem -and $fRem -gt 0) {
        $g.FillRectangle($fBrush, $trackX, 14, [Math]::Max(2, [int][Math]::Round($trackW * $fRem / 100.0)), 5)
    }

    $pctFont = New-Object Drawing.Font 'Consolas', 7, ([Drawing.FontStyle]::Bold)
    $pctColor = if ($isUnknown) { [Drawing.Color]::FromArgb(255, 148, 163, 184) } else { [Drawing.Color]::FromArgb(255, 226, 232, 240) }
    $pctBrush = New-Object Drawing.SolidBrush $pctColor
    $subPctBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 148, 163, 184))
    $rightFmt = New-Object Drawing.StringFormat
    $rightFmt.Alignment = [Drawing.StringAlignment]::Far
    $rightFmt.LineAlignment = [Drawing.StringAlignment]::Center
    if ($isUnknown) {
        $g.DrawString('미수집', $pctFont, $subPctBrush, (New-Object Drawing.RectangleF ($trackX + $trackW + 2), 0, ($Width - ($trackX + $trackW + 6)), $Height), $rightFmt)
    } else {
        $wStr = if ($null -eq $wRem) { '7d ?' } else { "7d $([int][Math]::Round($wRem))%" }
        $fStr = if ($null -eq $fRem) { '5h ?' } else { "5h $([int][Math]::Round($fRem))%" }
        $g.DrawString($wStr, $pctFont, $pctBrush, (New-Object Drawing.RectangleF ($trackX + $trackW + 2), 1, ($Width - ($trackX + $trackW + 6)), 11), $rightFmt)
        $g.DrawString($fStr, $pctFont, $subPctBrush, (New-Object Drawing.RectangleF ($trackX + $trackW + 2), 12, ($Width - ($trackX + $trackW + 6)), 11), $rightFmt)
    }

    foreach ($d in @($bgBrush, $borderPen, $badgeBrush, $badgeTextBrush, $badgeFont, $centerFmt, $labelFont, $labelBrush, $leftFmt, $trackBrush, $wBrush, $fBrush, $pctFont, $pctBrush, $subPctBrush, $rightFmt)) {
        $d.Dispose()
    }
    $g.Dispose()
    return $bitmap
}

function Test-CreditCount($Value) {
    $numeric = $Value -is [byte] -or $Value -is [int16] -or $Value -is [int32] -or $Value -is [int64] -or $Value -is [decimal] -or $Value -is [double] -or $Value -is [single]
    return ($numeric -and $Value -ge 0 -and $Value -le 9007199254740991 -and [Math]::Floor([double]$Value) -eq $Value)
}

function Format-ActivityLine($Entry, [switch]$Brief) {
    if ($Brief) {
        $account = [string](Get-PropertyValue $Entry 'account') -replace '(?i)^codex[- ]?', 'C'
        $model = [string](Get-PropertyValue $Entry 'model')
        $status = [string](Get-PropertyValue $Entry 'status')
        $state = if ($status -eq 'running') { '실행 중' } elseif ($status -match '^2\d\d$' -or $status -eq 'completed') { '완료' } else { $status }
        $detail = if ($model) { $model } else { '확인 불가' }
        return "$account · 요청 모델 $detail · $state"
    }
    return "$($Entry.startedAt) $($Entry.account) 요청 모델 $($Entry.model) · 요청 ID $($Entry.id) $($Entry.method) $($Entry.path) · $($Entry.status) · $([Math]::Round($Entry.durationMs / 1000, 1))s"
}

function Get-ResetDisplay($Item) {
    $value = Get-PropertyValue $Item 'availableCount'
    $valid = Test-CreditCount $value
    $empty = $valid -and $value -eq 0
    $count = if ($valid) { "${value}개" } else { '?' }
    $reason = Get-PropertyValue $Item 'error'
    $hint = if ($empty) { '0개 · 보유 없음 · 리셋 불가' } elseif ($reason) { [string]$reason } elseif ($valid) { "리셋권 $count" } else { '리셋권 확인 불가' }
    return [pscustomobject]@{ Text = "리셋 $count"; Enabled = -not $empty; Hint = $hint }
}

function Get-PreviewData([string]$Path) {
    Assert-LocalUrl -Value $DashboardUrl
    try { return Invoke-RestMethod -Uri "$($DashboardUrl.TrimEnd('/'))$Path" -Method Get -TimeoutSec 2 } catch { return $null }
}

# ---------------------------------------------------------------------------
# -PreviewPath: render the account circles to a PNG and exit without opening the UI
# ---------------------------------------------------------------------------

if ($PreviewPath) {
    $status = Get-Status
    $accounts = @(ConvertTo-WidgetAccounts $status)

    $resetData = Get-PreviewData '/api/reset/status'
    $activityData = Get-PreviewData '/api/activity'
    $resetById = @{}
    foreach ($item in @(Get-PropertyValue $resetData 'accounts')) {
        $id = Get-PropertyValue $item 'accountId'
        if ($id) { $resetById[[string]$id] = $item }
    }
    $caption = 'Activity 확인 불가'
    $state = Get-PropertyValue $activityData 'state'
    if ($state -eq 'running' -or $state -eq 'idle') {
        $entries = @(@(Get-PropertyValue $activityData 'active') + @(Get-PropertyValue $activityData 'recent') | Where-Object { $null -ne $_ })
        $caption = if ($entries.Count) { Format-ActivityLine $entries[0] -Brief } else { 'Activity 대기 중' }
    }
    $useBarLayout = Test-UseBarLayout $accounts
    $iconSize = 64
    $btnHeight = 20
    $gap = 10
    $padding = 8
    $barWidth = 224
    $rowHeight = 24
    $rowGap = 4
    $barBtnWidth = 68
    $barColGap = 6
    $layoutCount = [Math]::Max(1, $accounts.Count)

    if ($useBarLayout) {
        $canvasWidth = $padding * 2 + $barWidth + $barColGap + $barBtnWidth
        $canvasHeight = $padding * 2 + $rowHeight * $layoutCount + $rowGap * ($layoutCount - 1) + 24
    } else {
        $canvasWidth = $padding * 2 + $iconSize * $layoutCount + $gap * ($layoutCount - 1)
        $canvasHeight = $padding * 2 + $iconSize + $btnHeight + 42
    }
    $canvas = New-Object Drawing.Bitmap $canvasWidth, $canvasHeight
    $g = [Drawing.Graphics]::FromImage($canvas)
    $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([Drawing.Color]::FromArgb(255, 22, 24, 31))

    $btnFont = New-Object Drawing.Font 'Segoe UI', 8, ([Drawing.FontStyle]::Bold)
    $btnBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 192, 132, 252))
    $subTagBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 148, 163, 184))
    $btnBgBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 30, 41, 59))
    $btnBorderPen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(255, 120, 80, 180)), 1
    $sf = New-Object Drawing.StringFormat
    $sf.Alignment = [Drawing.StringAlignment]::Center
    $sf.LineAlignment = [Drawing.StringAlignment]::Center

    for ($i = 0; $i -lt $accounts.Count; $i++) {
        $account = $accounts[$i]
        $vendor = [string](Get-PropertyValue $account 'Vendor')
        if ([string]::IsNullOrWhiteSpace($vendor)) { $vendor = 'codex' }
        $badgeText = [string](Get-PropertyValue $account 'BadgeText')

        if ($useBarLayout) {
            $y = $padding + $i * ($rowHeight + $rowGap)
            $barBmp = New-QuotaBarBitmap -Label $account.Name -BadgeText $badgeText -Vendor $vendor -AccountId $account.AccountId -WeeklyUsed (Get-UsedPercent $account.Weekly) -FiveHourUsed (Get-UsedPercent $account.FiveHour) -Width $barWidth -Height $rowHeight
            $g.DrawImage($barBmp, $padding, $y, $barWidth, $rowHeight)
            $barBmp.Dispose()

            $bx = $padding + $barWidth + $barColGap
            $rect = New-Object Drawing.RectangleF $bx, $y, $barBtnWidth, $rowHeight
            $g.FillRectangle($btnBgBrush, $rect)
            $g.DrawRectangle($btnBorderPen, $bx, $y, $barBtnWidth, $rowHeight)
            if ([bool](Get-PropertyValue $account 'IsAntigravity')) {
                $g.DrawString([string](Get-PropertyValue $account 'ButtonText'), $btnFont, $subTagBrush, $rect, $sf)
            } else {
                $display = Get-ResetDisplay $resetById[$account.AccountId]
                $textBrush = if ($display.Enabled) { $btnBrush } else { [Drawing.SystemBrushes]::GrayText }
                $g.DrawString($display.Text, $btnFont, $textBrush, $rect, $sf)
            }
        } else {
            $x = $padding + $i * ($iconSize + $gap)
            $icon = New-ScaledQuotaIconBitmap -AccountNumber $account.Number -WeeklyUsed (Get-UsedPercent $account.Weekly) -FiveHourUsed (Get-UsedPercent $account.FiveHour) -Size $iconSize -BadgeText $badgeText -Vendor $vendor
            $g.DrawImage($icon, $x, $padding, $iconSize, $iconSize)
            $icon.Dispose()

            $btnY = $padding + $iconSize + 2
            $rect = New-Object Drawing.RectangleF $x, $btnY, $iconSize, $btnHeight
            $g.FillRectangle($btnBgBrush, $rect)
            $g.DrawRectangle($btnBorderPen, $x, $btnY, $iconSize, $btnHeight)
            if ([bool](Get-PropertyValue $account 'IsAntigravity')) {
                $g.DrawString([string](Get-PropertyValue $account 'ButtonText'), $btnFont, $btnBrush, $rect, $sf)
                $reserveRect = New-Object Drawing.RectangleF $x, ($btnY + $btnHeight), $iconSize, 18
                $g.DrawString([string](Get-PropertyValue $account 'SubText'), $btnFont, $btnBrush, $reserveRect, $sf)
            } else {
                $display = Get-ResetDisplay $resetById[$account.AccountId]
                $textBrush = if ($display.Enabled) { $btnBrush } else { [Drawing.SystemBrushes]::GrayText }
                $g.DrawString($display.Text, $btnFont, $textBrush, $rect, $sf)
                $reserveRect = New-Object Drawing.RectangleF $x, ($btnY + $btnHeight), $iconSize, 18
                $g.DrawString((Format-Reserve $account.Reserve -Brief), $btnFont, $btnBrush, $reserveRect, $sf)
            }
        }
    }

    $captionFont = New-Object Drawing.Font 'Segoe UI', 8
    $captionBrush = New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 148, 163, 184))
    $sf.Trimming = [Drawing.StringTrimming]::EllipsisCharacter
    $sf.FormatFlags = [Drawing.StringFormatFlags]::NoWrap
    $captionY = if ($useBarLayout) { $canvasHeight - $padding - 18 } else { $padding + $iconSize + $btnHeight + 23 }
    $captionRect = New-Object Drawing.RectangleF $padding, $captionY, ($canvasWidth - 2 * $padding), 18
    $g.DrawString($caption, $captionFont, $captionBrush, $captionRect, $sf)
    $captionFont.Dispose()
    $captionBrush.Dispose()
    $btnFont.Dispose()
    $btnBrush.Dispose()
    $subTagBrush.Dispose()
    $btnBgBrush.Dispose()
    $btnBorderPen.Dispose()
    $sf.Dispose()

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

$iconSize = 64
$btnHeight = 20
$gap = 10
$padding = 8
$formWidth = $padding * 2 + $iconSize
$formHeight = $padding * 2 + $iconSize + $btnHeight + 42

$form = New-Object Windows.Forms.Form
$form.FormBorderStyle = [Windows.Forms.FormBorderStyle]::None
$form.ShowInTaskbar = $true
$form.TopMost = $true
$form.StartPosition = [Windows.Forms.FormStartPosition]::Manual
$form.Size = New-Object Drawing.Size $formWidth, $formHeight
$form.BackColor = [Drawing.Color]::FromArgb(255, 1, 1, 1)
$form.TransparencyKey = [Drawing.Color]::FromArgb(255, 1, 1, 1)

$form.Text = 'TeamCodex Quota Widget'

$workingArea = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$defaultLeft = $workingArea.Right - $formWidth - 160
$defaultTop = $workingArea.Bottom - $formHeight - 8
$initialLeft = if ($null -ne $Left) { $Left } else { $defaultLeft }
$initialTop = if ($null -ne $Top) { $Top } else { $defaultTop }
$form.Location = New-Object Drawing.Point $initialLeft, $initialTop

$baseUrl = $DashboardUrl.TrimEnd('/')
$activityLabel = New-Object Windows.Forms.Label
$activityLabel.AutoSize = $false
$activityLabel.AutoEllipsis = $true
$activityLabel.TextAlign = [Drawing.ContentAlignment]::MiddleCenter
$activityLabel.Size = New-Object Drawing.Size ($formWidth - ($padding * 2)), 18
$activityLabel.Location = New-Object Drawing.Point $padding, ($padding + $iconSize + $btnHeight + 23)
$activityLabel.ForeColor = [Drawing.Color]::FromArgb(255, 148, 163, 184)
$activityLabel.Font = New-Object Drawing.Font 'Segoe UI', 8
$activityLabel.Text = '작업 상태 확인 중...'
$form.Controls.Add($activityLabel)

$contextMenu = New-Object Windows.Forms.ContextMenuStrip
$resetSeparator = $contextMenu.Items.Add('-')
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
$script:resetButtons = @()
$script:activityPending = $false
$script:activityRunning = $false
$script:activityFrame = 0
$script:resetStatusPending = $false
$script:resetStatusTask = $null
$script:resetStatusClient = $null
$script:activityTask = $null
$script:activityClient = $null

function Sync-WidgetAccounts {
    param([array]$Accounts)

    $wanted = @{}
    foreach ($account in $Accounts) { $wanted[[string]$account.AccountId] = $account }
    foreach ($entry in @($script:pictureBoxes)) {
        if ($wanted.ContainsKey([string]$entry.AccountId)) { continue }
        if ($null -ne $entry.PictureBox.Image) { $entry.PictureBox.Image.Dispose(); $entry.PictureBox.Image = $null }
        foreach ($control in @($entry.PictureBox, $entry.ReserveLabel, $entry.Button)) {
            $toolTip.SetToolTip($control, $null)
            $form.Controls.Remove($control)
            $control.Dispose()
        }
        if ($null -ne $entry.MenuItem) {
            [void]$contextMenu.Items.Remove($entry.MenuItem)
            $entry.MenuItem.Dispose()
        }
    }

    $existing = @{}
    foreach ($entry in @($script:pictureBoxes)) {
        if ($wanted.ContainsKey([string]$entry.AccountId)) { $existing[[string]$entry.AccountId] = $entry }
    }
    $ordered = @()
    foreach ($account in $Accounts) {
        $id = [string]$account.AccountId
        $isAgy = [bool](Get-PropertyValue $account 'IsAntigravity')
        $vendor = [string](Get-PropertyValue $account 'Vendor')
        if ([string]::IsNullOrWhiteSpace($vendor)) { $vendor = 'codex' }
        $badgeText = [string](Get-PropertyValue $account 'BadgeText')
        $entry = $existing[$id]
        if ($null -eq $entry) {
            $pictureBox = New-Object Windows.Forms.PictureBox
            $pictureBox.Size = New-Object Drawing.Size $iconSize, $iconSize
            $pictureBox.SizeMode = [Windows.Forms.PictureBoxSizeMode]::StretchImage
            $pictureBox.BackColor = [Drawing.Color]::Transparent
            $pictureBox.ContextMenuStrip = $contextMenu
            $pictureBox.add_MouseDown($dragMouseDown)
            $pictureBox.add_MouseMove($dragMouseMove)
            $pictureBox.add_MouseUp($dragMouseUp)
            $form.Controls.Add($pictureBox)

            $reserveLabel = New-Object Windows.Forms.Label
            $reserveLabel.Text = if ($isAgy) { [string](Get-PropertyValue $account 'SubText') } else { 'Reserve ?' }
            $reserveLabel.ForeColor = [Drawing.Color]::LightSteelBlue
            $reserveLabel.Font = New-Object Drawing.Font 'Segoe UI', 7
            $reserveLabel.Size = New-Object Drawing.Size $iconSize, 18
            $form.Controls.Add($reserveLabel)

            $resetBtn = New-Object Windows.Forms.Button
            $resetBtn.Size = New-Object Drawing.Size $iconSize, $btnHeight
            $resetBtn.FlatStyle = [Windows.Forms.FlatStyle]::Flat
            $resetBtn.FlatAppearance.BorderSize = 1
            $resetBtn.FlatAppearance.BorderColor = [Drawing.Color]::FromArgb(255, 120, 80, 180)
            $resetBtn.BackColor = [Drawing.Color]::FromArgb(255, 30, 41, 59)
            $resetBtn.ForeColor = [Drawing.Color]::FromArgb(255, 192, 132, 252)
            $resetBtn.Font = New-Object Drawing.Font 'Segoe UI', 8, ([Drawing.FontStyle]::Bold)
            $resetBtn.ContextMenuStrip = $contextMenu
            if ($isAgy) {
                $resetBtn.Text = [string](Get-PropertyValue $account 'ButtonText')
                $resetBtn.Enabled = $false
                $menuItem = $null
            } else {
                $resetBtn.Text = '리셋 ?'
                $resetBtn.Cursor = [Windows.Forms.Cursors]::Hand
                $resetBtn.add_Click({ param($sender, $e) Start-Process -FilePath $sender.Tag })
                $menuItem = New-Object Windows.Forms.ToolStripMenuItem
                $menuItem.add_Click({ param($sender, $e) Start-Process -FilePath $sender.Tag })
            }
            $form.Controls.Add($resetBtn)

            $entry = [pscustomobject]@{
                AccountId = $id
                Name = [string]$account.Name
                Number = $account.Number
                BadgeText = $badgeText
                Vendor = $vendor
                IsAntigravity = $isAgy
                SubText = [string](Get-PropertyValue $account 'SubText')
                ButtonText = [string](Get-PropertyValue $account 'ButtonText')
                PictureBox = $pictureBox
                ReserveLabel = $reserveLabel
                Button = $resetBtn
                MenuItem = $menuItem
            }
        }
        $entry.Name = [string]$account.Name
        $entry.Number = $account.Number
        $entry.BadgeText = $badgeText
        $entry.Vendor = $vendor
        $entry.IsAntigravity = $isAgy
        if (-not $isAgy -and $null -ne $entry.MenuItem) {
            $entry.Button.Tag = "$baseUrl/#reset=$id"
            $entry.MenuItem.Text = "Reset Codex $($account.Number)"
            $entry.MenuItem.Tag = "$baseUrl/#reset=$id"
        } elseif ($isAgy) {
            $entry.Button.Text = [string](Get-PropertyValue $account 'ButtonText')
            $entry.Button.Enabled = $false
            $toolTip.SetToolTip($entry.Button, "$($account.Name) 스냅샷 (리셋권 없음)")
        }
        $ordered += $entry
    }

    $modeVar = [string](Get-Variable -Name LayoutMode -Scope Script -ValueOnly -ErrorAction SilentlyContinue)
    if ([string]::IsNullOrWhiteSpace($modeVar)) { $modeVar = [string](Get-Variable -Name LayoutMode -ValueOnly -ErrorAction SilentlyContinue) }
    $useBar = ($modeVar -eq 'Bar') -or (($modeVar -ne 'Circle') -and (@($ordered | Where-Object { $null -ne $_ -and [bool](Get-PropertyValue $_ 'IsAntigravity') }).Count -gt 0))
    $barWidth = 224
    $rowHeight = 24
    $rowGap = 4
    $barBtnWidth = 68
    $barColGap = 6

    foreach ($entry in $ordered) {
        if ($null -ne $entry.MenuItem) { [void]$contextMenu.Items.Remove($entry.MenuItem) }
    }
    $menuIdx = 0
    for ($i = 0; $i -lt $ordered.Count; $i++) {
        $entry = $ordered[$i]
        if ($null -ne $entry.MenuItem) {
            [void]$contextMenu.Items.Insert($menuIdx, $entry.MenuItem)
            $menuIdx++
        }
        if ($useBar) {
            $y = $padding + $i * ($rowHeight + $rowGap)
            $entry.PictureBox.Size = New-Object Drawing.Size $barWidth, $rowHeight
            $entry.PictureBox.Location = New-Object Drawing.Point $padding, $y
            $entry.Button.Size = New-Object Drawing.Size $barBtnWidth, $rowHeight
            $entry.Button.Location = New-Object Drawing.Point ($padding + $barWidth + $barColGap), $y
            $entry.ReserveLabel.Visible = $false
            $entry.ReserveLabel.Size = New-Object Drawing.Size 0, 0
            $entry.ReserveLabel.Location = New-Object Drawing.Point 0, 0
        } else {
            $x = $padding + $i * ($iconSize + $gap)
            $entry.PictureBox.Size = New-Object Drawing.Size $iconSize, $iconSize
            $entry.PictureBox.Location = New-Object Drawing.Point $x, $padding
            $entry.Button.Size = New-Object Drawing.Size $iconSize, $btnHeight
            $entry.Button.Location = New-Object Drawing.Point $x, ($padding + $iconSize + 2)
            $entry.ReserveLabel.Visible = $true
            $entry.ReserveLabel.Size = New-Object Drawing.Size $iconSize, 18
            $entry.ReserveLabel.Location = New-Object Drawing.Point $x, ($padding + $iconSize + $btnHeight + 2)
        }
    }
    $script:pictureBoxes = $ordered
    $script:resetButtons = @($ordered | Where-Object { -not $_.IsAntigravity } | ForEach-Object { [pscustomobject]@{ AccountId = $_.AccountId; Button = $_.Button } })
    $layoutCount = [Math]::Max(1, $ordered.Count)
    if ($useBar) {
        $newWidth = $padding * 2 + $barWidth + $barColGap + $barBtnWidth
        $newHeight = $padding * 2 + $rowHeight * $layoutCount + $rowGap * ($layoutCount - 1) + 24
        $actY = $newHeight - $padding - 18
    } else {
        $newWidth = $padding * 2 + $iconSize * $layoutCount + $gap * ($layoutCount - 1)
        $newHeight = $formHeight
        $actY = $padding + $iconSize + $btnHeight + 23
    }
    $workingArea = [Windows.Forms.Screen]::FromControl($form).WorkingArea
    $form.Size = New-Object Drawing.Size $newWidth, $newHeight
    if ($form.Right -gt $workingArea.Right) {
        $form.Left = [Math]::Max($workingArea.Left, $workingArea.Right - $newWidth)
    }
    if ($form.Bottom -gt $workingArea.Bottom) {
        $form.Top = [Math]::Max($workingArea.Top, $workingArea.Bottom - $newHeight)
    }
    $activityLabel.Location = New-Object Drawing.Point $padding, $actY
    $activityLabel.Size = New-Object Drawing.Size ($newWidth - ($padding * 2)), 18
}

function Update-ResetCountsAsync {
    if ($script:resetStatusPending) { return }
    $script:resetStatusPending = $true
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(2)
    $script:resetStatusClient = $client
    $script:resetStatusTask = $client.GetStringAsync("$baseUrl/api/reset/status")
}

function Complete-ResetCountsAsync {
    if (-not $script:resetStatusPending -or $null -eq $script:resetStatusTask) { return }
    if (-not $script:resetStatusTask.IsCompleted) { return }
    foreach ($entry in $script:resetButtons) {
        $entry.Button.Text = '리셋 ?'
        $entry.Button.Enabled = $true
        $toolTip.SetToolTip($entry.Button, '리셋권 확인 불가')
    }
    try {
        if ($script:resetStatusTask.Status -eq [Threading.Tasks.TaskStatus]::RanToCompletion) {
            $json = $script:resetStatusTask.Result | ConvertFrom-Json
            $byId = @{}
            foreach ($item in @($json.accounts)) { if ($item.accountId) { $byId[[string]$item.accountId] = $item } }
            foreach ($entry in $script:resetButtons) {
                $item = $byId[[string]$entry.AccountId]
                $display = Get-ResetDisplay $item
                $entry.Button.Text = $display.Text
                $entry.Button.Enabled = $display.Enabled
                $toolTip.SetToolTip($entry.Button, $display.Hint)
            }
        }
    } catch { }
    $script:resetStatusClient.Dispose(); $script:resetStatusClient = $null
    $script:resetStatusTask = $null; $script:resetStatusPending = $false
}

function Update-ActivityAsync {
    if ($script:activityPending) { return }
    $script:activityPending = $true
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(2)
    $script:activityClient = $client
    $script:activityTask = $client.GetStringAsync("$baseUrl/api/activity")
}

function Complete-ActivityAsync {
    if (-not $script:activityPending -or $null -eq $script:activityTask -or -not $script:activityTask.IsCompleted) { return }
    $toolTip.SetToolTip($activityLabel, '')
    try {
        if ($script:activityTask.Status -eq [Threading.Tasks.TaskStatus]::RanToCompletion) {
            $json = $script:activityTask.Result | ConvertFrom-Json
            $state = [string]$json.state
            $script:activityRunning = $false
            if ($state -eq 'running' -or $state -eq 'idle') {
                $entries = @($json.active) + @($json.recent)
                $entries = @($entries | Where-Object { $null -ne $_ })
                if ($entries.Count -gt 0) {
                    $script:activityCaption = Format-ActivityLine $entries[0] -Brief
                    $activityLabel.Text = $script:activityCaption
                    $script:activityRunning = $state -eq 'running'
                    $history = ($entries | ForEach-Object { Format-ActivityLine $_ }) -join "`n"
                    $toolTip.SetToolTip($activityLabel, $history)
                } else { $activityLabel.Text = 'Activity 대기 중' }
            } else { $activityLabel.Text = 'Activity 확인 불가' }
        } else {
        $script:activityRunning = $false
        $activityLabel.Text = '작업 상태 확인 불가'
        }
    } catch { $script:activityRunning = $false; $activityLabel.Text = '작업 상태 확인 불가' }
    $script:activityClient.Dispose(); $script:activityClient = $null
    $script:activityTask = $null; $script:activityPending = $false
}

function Update-WidgetIcons {
    param($status)
    $authoritative = Test-AuthoritativeStatus $status
    if ($authoritative) {
        $accounts = @(ConvertTo-WidgetAccounts $status)
        Sync-WidgetAccounts $accounts
    } else {
        $accounts = @($script:pictureBoxes | ForEach-Object {
            [pscustomobject]@{
                AccountId = $_.AccountId
                Number = $_.Number
                BadgeText = (Get-PropertyValue $_ 'BadgeText')
                Vendor = (Get-PropertyValue $_ 'Vendor')
                IsAntigravity = [bool](Get-PropertyValue $_ 'IsAntigravity')
                SubText = (Get-PropertyValue $_ 'SubText')
                ButtonText = (Get-PropertyValue $_ 'ButtonText')
                Name = if (-not [string]::IsNullOrWhiteSpace([string](Get-PropertyValue $_ 'Name'))) {
                    [string](Get-PropertyValue $_ 'Name')
                } elseif ([bool](Get-PropertyValue $_ 'IsAntigravity')) {
                    if ($_.AccountId -match 'claude') { 'Anti Claude' } else { 'Anti Gemini' }
                } else { "Codex $($_.Number)" }
                FiveHour = $null
                Weekly = $null
                Reserve = $null
            }
        })
    }
    $modeVar = [string](Get-Variable -Name LayoutMode -Scope Script -ValueOnly -ErrorAction SilentlyContinue)
    if ([string]::IsNullOrWhiteSpace($modeVar)) { $modeVar = [string](Get-Variable -Name LayoutMode -ValueOnly -ErrorAction SilentlyContinue) }
    $useBar = ($modeVar -eq 'Bar') -or (($modeVar -ne 'Circle') -and (@($accounts | Where-Object { $null -ne $_ -and [bool](Get-PropertyValue $_ 'IsAntigravity') }).Count -gt 0))
    $byId = @{}
    foreach ($account in $accounts) { $byId[[string]$account.AccountId] = $account }
    foreach ($entry in $script:pictureBoxes) {
        $account = $byId[[string]$entry.AccountId]
        $vendor = [string](Get-PropertyValue $entry 'Vendor')
        if ([string]::IsNullOrWhiteSpace($vendor)) { $vendor = 'codex' }
        $badgeText = [string](Get-PropertyValue $entry 'BadgeText')
        $bitmap = if ($useBar) {
            $rowName = [string](Get-PropertyValue $account 'Name')
            if ([string]::IsNullOrWhiteSpace($rowName)) { $rowName = [string]$entry.AccountId }
            New-QuotaBarBitmap -Label $rowName -BadgeText $badgeText -Vendor $vendor -AccountId $entry.AccountId -WeeklyUsed (Get-UsedPercent $account.Weekly) -FiveHourUsed (Get-UsedPercent $account.FiveHour) -Width 224 -Height 24
        } else {
            New-ScaledQuotaIconBitmap -AccountNumber $entry.Number -WeeklyUsed (Get-UsedPercent $account.Weekly) -FiveHourUsed (Get-UsedPercent $account.FiveHour) -Size $iconSize -BadgeText $badgeText -Vendor $vendor
        }
        $oldImage = $entry.PictureBox.Image
        $entry.PictureBox.Image = $bitmap
        if ($null -ne $oldImage) { $oldImage.Dispose() }
        $toolTip.SetToolTip($entry.PictureBox, (Format-Tooltip $account))
        if ([bool](Get-PropertyValue $entry 'IsAntigravity')) {
            $subText = [string](Get-PropertyValue $account 'SubText')
            $entry.ReserveLabel.Text = $subText
            $toolTip.SetToolTip($entry.ReserveLabel, "$($account.Name) ($subText)")
        } else {
            $entry.ReserveLabel.Text = Format-Reserve $account.Reserve -Brief
            $toolTip.SetToolTip($entry.ReserveLabel, (Format-Reserve $account.Reserve))
        }
    }
}

$script:statusTask = $null
$script:statusClient = $null
function Update-StatusAsync {
    if ($null -ne $script:statusTask) { return }
    Assert-LocalUrl -Value $StatusUrl -RequiredPath '/api/status'
    $script:statusClient = New-Object System.Net.Http.HttpClient
    $script:statusClient.Timeout = [TimeSpan]::FromSeconds(5)
    $script:statusTask = $script:statusClient.GetStringAsync($StatusUrl)
}
function Complete-StatusAsync {
    if ($null -eq $script:statusTask -or -not $script:statusTask.IsCompleted) { return }
    $status = $null
    try { if ($script:statusTask.Status -eq [Threading.Tasks.TaskStatus]::RanToCompletion) { $status = $script:statusTask.Result | ConvertFrom-Json } } catch { }
    $script:statusClient.Dispose(); $script:statusClient = $null; $script:statusTask = $null
    Update-WidgetIcons $status
}
Update-WidgetIcons $null
Update-StatusAsync
Update-ResetCountsAsync
Update-ActivityAsync
$timer = New-Object Windows.Forms.Timer
$timer.Interval = $RefreshSeconds * 1000
$timer.add_Tick({ Complete-ResetCountsAsync; Complete-ActivityAsync; Complete-StatusAsync; Update-StatusAsync; Update-ResetCountsAsync; Update-ActivityAsync })
$timer.Start()
$animationTimer = New-Object Windows.Forms.Timer
$animationTimer.Interval = 150
$animationTimer.add_Tick({
    Complete-ResetCountsAsync; Complete-ActivityAsync; Complete-StatusAsync
    if ($script:activityRunning) {
        $frames = @('◐','◓','◑','◒')
        $script:activityFrame = ($script:activityFrame + 1) % $frames.Count
        $activityLabel.Text = "$($frames[$script:activityFrame]) $script:activityCaption"
    }
})
$animationTimer.Start()

try {
    [Windows.Forms.Application]::Run($form)
} finally {
    $timer.Stop()
    $timer.Dispose()
    $animationTimer.Stop()
    $animationTimer.Dispose()
    foreach ($entry in $script:pictureBoxes) {
        if ($null -ne $entry.PictureBox.Image) { $entry.PictureBox.Image.Dispose() }
    }
    foreach ($client in @($script:statusClient, $script:resetStatusClient, $script:activityClient)) { if ($null -ne $client) { $client.Dispose() } }
    $form.Dispose()
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
