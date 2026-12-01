#Requires -Version 5.1
<#
.SYNOPSIS
    Agent Assemble (AA) v2.0 -- interactive installer for Windows (PowerShell 5.1+).

.PARAMETER Defaults
    Skip all interactive prompts and accept all default values.

.PARAMETER SkipHooks
    Skip wiring enforcement hooks and the Git hooks path.

.EXAMPLE
    .\install.ps1
    .\install.ps1 -Defaults
#>
param(
    [switch]$Defaults,
    [switch]$SkipHooks
)

Set-StrictMode -Off
$ErrorActionPreference = 'Stop'

# ---------- Colour helpers ---------------------------------------------------
function Write-Step  { param([string]$Msg) Write-Host "[AA] $Msg" -ForegroundColor Cyan }
function Write-Ok    { param([string]$Msg) Write-Host " OK  $Msg" -ForegroundColor Green }
function Write-Warn  { param([string]$Msg) Write-Host "WARN $Msg" -ForegroundColor Yellow }
function Write-Fail  { param([string]$Msg) Write-Host "FAIL $Msg" -ForegroundColor Red }
function Write-Info  { param([string]$Msg) Write-Host "     $Msg" -ForegroundColor Gray }

# ---------- Paths ------------------------------------------------------------
$RepoRoot = $PSScriptRoot
$McpScript = Join-Path $RepoRoot 'aa-mcp.mjs'
$ConfigDst = Join-Path $RepoRoot 'aa.config.jsonc'
$Timestamp = (Get-Date -Format 'yyyyMMdd_HHmmss')

# PS 5.1's Set-Content -Encoding utf8 writes a BOM, which breaks aa-mcp.mjs's JSON.parse.
$Utf8NoBom = New-Object System.Text.UTF8Encoding $false
function Write-FileNoBom { param([string]$Path, [string]$Content) [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom) }

Write-Host ''
Write-Host '========================================' -ForegroundColor Magenta
Write-Host '  Agent Assemble v2.0  --  install.ps1 ' -ForegroundColor Magenta
Write-Host '========================================' -ForegroundColor Magenta
Write-Host ''

# ============================================================================
# §1  PRE-FLIGHT CHECKS
# ============================================================================
Write-Step 'Section 1: Pre-flight checks'

# node >= 20
$nodeOk = $false
try {
    $nodeVer = & node --version 2>$null
    if ($nodeVer -match 'v(\d+)') {
        $major = [int]$Matches[1]
        if ($major -ge 20) {
            $nodeOk = $true
            Write-Ok "node $nodeVer (>= 20)"
        } else {
            Write-Fail "node $nodeVer is too old (need >= 20)."
            Write-Info 'Download: https://nodejs.org/en/download'
            exit 1
        }
    }
} catch {}
if (-not $nodeOk) {
    Write-Fail 'node not found. Install Node.js >= 20:'
    Write-Info '  https://nodejs.org/en/download'
    exit 1
}

# git
try {
    $gitVer = & git --version 2>$null
    Write-Ok "git: $gitVer"
} catch {
    Write-Fail 'git not found. Install Git for Windows: https://git-scm.com/download/win'
    exit 1
}

# aa-mcp.mjs
if (-not (Test-Path $McpScript)) {
    Write-Fail "aa-mcp.mjs not found at: $McpScript"
    Write-Info 'Run install.ps1 from the repository root.'
    exit 1
}
Write-Ok 'aa-mcp.mjs found'

# Vendor CLI detection -------------------------------------------------------
Write-Step 'Detecting vendor CLIs...'

$DetectedVendors = @()

# codex / chatgpt (OpenAI)
$codexFound = $false
try { $null = Get-Command codex  -ErrorAction Stop; $codexFound = $true } catch {}
if (-not $codexFound) {
    try { $null = Get-Command chatgpt -ErrorAction Stop; $codexFound = $true } catch {}
}
if (-not $codexFound) {
    $codexUserDir = Join-Path $env:USERPROFILE '.codex'
    if (Test-Path $codexUserDir) { $codexFound = $true }
}
if (-not $codexFound) {
    $chatgptUserDir = Join-Path $env:USERPROFILE '.chatgpt'
    if (Test-Path $chatgptUserDir) { $codexFound = $true }
}
if (-not $codexFound) {
    $codexBinRoot = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin'
    if (Test-Path $codexBinRoot) {
        $codexDirs = Get-ChildItem -Path $codexBinRoot -Directory -ErrorAction SilentlyContinue
        foreach ($d in $codexDirs) {
            if ((Test-Path (Join-Path $d.FullName 'codex.exe')) -or (Test-Path (Join-Path $d.FullName 'chatgpt.exe'))) {
                $codexFound = $true; break
            }
        }
    }
}
if (-not $codexFound) {
    $chatgptBinRoot = Join-Path $env:LOCALAPPDATA 'OpenAI\ChatGPT\bin'
    if (Test-Path $chatgptBinRoot) {
        $chatgptDirs = Get-ChildItem -Path $chatgptBinRoot -Directory -ErrorAction SilentlyContinue
        foreach ($d in $chatgptDirs) {
            if ((Test-Path (Join-Path $d.FullName 'codex.exe')) -or (Test-Path (Join-Path $d.FullName 'chatgpt.exe'))) {
                $codexFound = $true; break
            }
        }
    }
}
if ($codexFound) {
    $DetectedVendors += 'codex'
    Write-Ok 'codex/chatgpt (OpenAI) detected'
} else {
    Write-Info 'codex/chatgpt (OpenAI): not found'
}

# antigravity (agy)
$agyFound   = $false
$agyExePath = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
if (Test-Path $agyExePath) { $agyFound = $true }
if (-not $agyFound) {
    try { $null = Get-Command agy -ErrorAction Stop; $agyFound = $true } catch {}
}
if ($agyFound) {
    $DetectedVendors += 'antigravity'
    Write-Ok 'antigravity (agy) detected'
} else {
    Write-Info 'antigravity (agy): not found'
}

# claude
$claudeFound = $false
try { $null = Get-Command claude -ErrorAction Stop; $claudeFound = $true } catch {}
if ($claudeFound) {
    $DetectedVendors += 'claude'
    Write-Ok 'claude detected'
} else {
    Write-Info 'claude: not found'
}

if ($DetectedVendors.Count -eq 0) {
    Write-Warn 'No vendor CLIs detected. Defaulting to claude.'
    $DetectedVendors += 'claude'
}

# node-pty (optional)
    $nodePtyPath = Join-Path $RepoRoot 'node_modules\node-pty'
if (Test-Path $nodePtyPath) {
    Write-Ok 'node-pty present (antigravity adapter ready)'
} else {
    Write-Warn 'node-pty not found. Antigravity adapter may degrade.'
    Write-Info '  To install: npm install  (in repo root)'
}

# ============================================================================
# §2  INTERACTIVE SELECTION
# ============================================================================
Write-Host ''
Write-Step 'Section 2: Configuration'

# Helper: numbered menu
function Read-Choice {
    param(
        [string]   $Prompt,
        [string[]] $Options,
        [string]   $Default
    )
    Write-Host ''
    Write-Host "  $Prompt" -ForegroundColor White
    for ($idx = 0; $idx -lt $Options.Count; $idx++) {
        $mark = ''
        if ($Options[$idx] -eq $Default) { $mark = ' (default)' }
        Write-Host ("  [{0}] {1}{2}" -f ($idx + 1), $Options[$idx], $mark) -ForegroundColor Gray
    }
    $raw = Read-Host '  Enter number or press Enter for default'
    $raw = $raw.Trim()
    if ($raw -eq '') { return $Default }
    $chosen = 0
    if ([int]::TryParse($raw, [ref]$chosen)) {
        if ($chosen -ge 1 -and $chosen -le $Options.Count) {
            return $Options[$chosen - 1]
        }
    }
    Write-Warn "Invalid choice, using default: $Default"
    return $Default
}

# Front (PM) CLI
$defaultFront = 'claude'
if ($DetectedVendors -contains 'claude')       { $defaultFront = 'claude' }
elseif ($DetectedVendors -contains 'codex')    { $defaultFront = 'codex' }
elseif ($DetectedVendors -contains 'antigravity') { $defaultFront = 'antigravity' }

if ($Defaults) {
    $ChosenFront = $defaultFront
    Write-Info "Front (PM) CLI: $ChosenFront (default)"
} else {
    $ChosenFront = Read-Choice `
        -Prompt 'Select Front (PM) CLI -- this agent receives aa_* tools via MCP:' `
        -Options $DetectedVendors `
        -Default $defaultFront
}
Write-Ok "Front (PM): $ChosenFront"

# Coder chain
$DefaultCoderChain = @()
if ($DetectedVendors -contains 'codex') {
    $DefaultCoderChain += [PSCustomObject]@{ vendor = 'codex'; model = 'gpt-5.6-terra'; effort = 'high' }
}
if ($DetectedVendors -contains 'antigravity') {
    $DefaultCoderChain += [PSCustomObject]@{ vendor = 'antigravity'; model = 'Claude Sonnet 4.6 (Thinking)'; effort = '' }
    $DefaultCoderChain += [PSCustomObject]@{ vendor = 'antigravity'; model = 'Gemini 3.5 Flash (High)';      effort = '' }
}
if ($DefaultCoderChain.Count -eq 0) {
    $DefaultCoderChain += [PSCustomObject]@{ vendor = 'claude'; model = ''; effort = '' }
}

Write-Host ''
Write-Host '  Coder chain (tier 0 = primary, failover on QUOTA/TIMEOUT/DEAD):' -ForegroundColor White
Write-Info '  (codex tier0 model examples: gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna, gpt-5.5)'
for ($ci = 0; $ci -lt $DefaultCoderChain.Count; $ci++) {
    $t    = $DefaultCoderChain[$ci]
    $desc = "    Tier $ci : vendor=$($t.vendor)"
    if ($t.model)  { $desc += "  model=$($t.model)" }
    if ($t.effort) { $desc += "  effort=$($t.effort)" }
    Write-Host $desc -ForegroundColor Gray
}

$CoderChain = $DefaultCoderChain

if (-not $Defaults) {
    Write-Host ''
    $editChain = Read-Host '  Accept this coder chain? [Y/n]'
    $editChain = $editChain.Trim()
    if ($editChain -eq 'n' -or $editChain -eq 'N') {
        Write-Host '  Enter tiers one by one. Empty vendor to stop.' -ForegroundColor White
        $CoderChain = @()
        for ($ti = 0; $ti -lt 5; $ti++) {
            $prompt1 = "    Tier $ti vendor (codex/antigravity/claude, blank=stop)"
            $v = Read-Host $prompt1
            $v = $v.Trim()
            if ($v -eq '') { break }
            $prompt2 = "    Tier $ti model string (blank=none)"
            $m = Read-Host $prompt2
            $m = $m.Trim()
            $prompt3 = "    Tier $ti effort (blank=none)"
            $e = Read-Host $prompt3
            $e = $e.Trim()
            $CoderChain += [PSCustomObject]@{ vendor = $v; model = $m; effort = $e }
        }
        if ($CoderChain.Count -eq 0) {
            Write-Warn 'No tiers entered, using defaults.'
            $CoderChain = $DefaultCoderChain
        }
    }
}
Write-Ok "Coder chain: $($CoderChain.Count) tier(s)"

# QA model
$DefaultQaModel  = 'Gemini 3.1 Pro (High)'
$DefaultQaVendor = 'antigravity'

if ($Defaults) {
    $ChosenQaModel  = $DefaultQaModel
    $ChosenQaVendor = $DefaultQaVendor
    Write-Info "QA: $ChosenQaVendor / $ChosenQaModel (default)"
} else {
    Write-Host ''
    Write-Host '  QA reviewer (review_only: true):' -ForegroundColor White
    Write-Host "    Default vendor : $DefaultQaVendor" -ForegroundColor Gray
    Write-Host "    Default model  : $DefaultQaModel"  -ForegroundColor Gray
    $editQa = Read-Host '  Accept QA defaults? [Y/n]'
    $editQa = $editQa.Trim()
    if ($editQa -eq 'n' -or $editQa -eq 'N') {
        $ChosenQaVendor = Read-Host '  QA vendor (antigravity/claude/codex)'
        $ChosenQaVendor = $ChosenQaVendor.Trim()
        if ($ChosenQaVendor -eq '') { $ChosenQaVendor = $DefaultQaVendor }
        $ChosenQaModel = Read-Host '  QA model string'
        $ChosenQaModel = $ChosenQaModel.Trim()
        if ($ChosenQaModel -eq '') { $ChosenQaModel = $DefaultQaModel }
    } else {
        $ChosenQaModel  = $DefaultQaModel
        $ChosenQaVendor = $DefaultQaVendor
    }
}
Write-Ok "QA: $ChosenQaVendor / $ChosenQaModel"

# ============================================================================
# §3  GENERATE aa.config.jsonc
# ============================================================================
Write-Host ''
Write-Step 'Section 3: Generating aa.config.jsonc'

if (Test-Path $ConfigDst) {
    $bakPath = "$ConfigDst.bak-$Timestamp"
    Copy-Item -Path $ConfigDst -Destination $bakPath -Force
    Write-Ok "Backed up existing config -> $([System.IO.Path]::GetFileName($bakPath))"
}

# Build coder chain JSON lines
$coderLines = @()
foreach ($tier in $CoderChain) {
    $vnd = $tier.vendor
    $mdl = $tier.model
    $eff = $tier.effort
    if ($mdl -ne '' -and $eff -ne '') {
        $coderLines += '        { "vendor": "' + $vnd + '", "model": "' + $mdl + '", "effort": "' + $eff + '" }'
    } elseif ($mdl -ne '') {
        $coderLines += '        { "vendor": "' + $vnd + '", "model": "' + $mdl + '" }'
    } else {
        $coderLines += '        { "vendor": "' + $vnd + '" }'
    }
}
$coderChainJson = $coderLines -join ",`n"
$qaChainJson    = '        { "vendor": "' + $ChosenQaVendor + '", "model": "' + $ChosenQaModel + '" }'
$pmVendor       = $ChosenFront
# Concatenation must happen OUTSIDE @() — inside an array literal the comma binds
# tighter than +, splitting 'str' + $var into separate elements (broken JSON).
$cfgHeader   = '  // Agent Assemble (AA) v2 config -- generated by install.ps1 ' + $Timestamp
$pmChainJson = '        { "vendor": "' + $pmVendor + '" }'

# Build config lines manually to avoid here-string issues
$cfgLines = @(
    '{',
    $cfgHeader,
    '  "version": 2,',
    '  "entry": "pm",',
    '  "strict": false,',
    '  "timeouts": {',
    '    "idle_ms": 240000,',
    '    "hard_ms": 1800000',
    '  },',
    '  "agents": {',
    '    "pm": {',
    '      "role": "orchestrator",',
    '      "chain": [',
    $pmChainJson,
    '      ],',
    '      "delegates_to": ["coder", "qa"]',
    '    },',
    '    "coder": {',
    '      "role": "worker",',
    '      "chain": [',
    $coderChainJson,
    '      ]',
    '    },',
    '    "qa": {',
    '      "role": "worker",',
    '      "review_only": true,',
    '      "chain": [',
    $qaChainJson,
    '      ]',
    '    }',
    '  }',
    '}'
)
$configContent = $cfgLines -join "`n"
Write-FileNoBom -Path $ConfigDst -Content $configContent
Write-Ok 'aa.config.jsonc written'

# ============================================================================
# §4  MCP REGISTRATION
# ============================================================================
Write-Host ''
Write-Step "Section 4: MCP registration for: $ChosenFront"

$McpScriptAbs = $McpScript

if ($ChosenFront -eq 'claude') {
    # claude -------------------------------------------------------------------
    $claudeJsonPath = Join-Path $env:USERPROFILE '.claude.json'
    $registered     = $false

    $claudeCmd = $null
    try { $claudeCmd = Get-Command claude -ErrorAction Stop } catch {}

    if ($claudeCmd) {
        Write-Info "Attempting: claude mcp add aa node $McpScriptAbs"
        try {
            $addOut = & claude mcp add aa node $McpScriptAbs 2>&1
            if ($LASTEXITCODE -eq 0) {
                Write-Ok "Registered via 'claude mcp add'"
                $registered = $true
            } else {
                Write-Warn "'claude mcp add' returned non-zero; falling back to JSON merge."
                Write-Info $addOut
            }
        } catch {
            Write-Warn "'claude mcp add' failed; falling back to JSON merge."
        }
    }

    if (-not $registered) {
        $claudeObj = [PSCustomObject]@{ mcpServers = [PSCustomObject]@{} }
        if (Test-Path $claudeJsonPath) {
            $bakC = "$claudeJsonPath.bak-aa-$Timestamp"
            Copy-Item -Path $claudeJsonPath -Destination $bakC -Force
            Write-Ok "Backed up ~/.claude.json -> $([System.IO.Path]::GetFileName($bakC))"
            try {
                $raw = Get-Content -Path $claudeJsonPath -Raw -Encoding utf8
                $claudeObj = $raw | ConvertFrom-Json
            } catch {
                Write-Warn 'Could not parse ~/.claude.json; starting fresh.'
                $claudeObj = [PSCustomObject]@{ mcpServers = [PSCustomObject]@{} }
            }
        }
        if ($null -eq $claudeObj.mcpServers) {
            $claudeObj | Add-Member -MemberType NoteProperty -Name mcpServers -Value ([PSCustomObject]@{}) -Force
        }
        $aaServer = [PSCustomObject]@{ command = 'node'; args = @($McpScriptAbs) }
        $claudeObj.mcpServers | Add-Member -MemberType NoteProperty -Name aa -Value $aaServer -Force
        $claudeJson = $claudeObj | ConvertTo-Json -Depth 10
        Write-FileNoBom -Path $claudeJsonPath -Content $claudeJson
        Write-Ok 'MCP entry written to ~/.claude.json (mcpServers.aa)'
    }

} elseif ($ChosenFront -eq 'codex') {
    # codex --------------------------------------------------------------------
    $codexConfigDir  = Join-Path $env:USERPROFILE '.codex'
    $codexConfigPath = Join-Path $codexConfigDir 'config.toml'
    if (-not (Test-Path $codexConfigDir)) {
        New-Item -ItemType Directory -Path $codexConfigDir -Force | Out-Null
    }
    $mcpAbsEsc = $McpScriptAbs -replace '\\', '\\'
    if (Test-Path $codexConfigPath) {
        $tomlContent = Get-Content -Path $codexConfigPath -Raw -Encoding utf8
        if ($tomlContent -match '\[mcp_servers\.aa\]') {
            Write-Warn '[mcp_servers.aa] already exists in ~/.codex/config.toml -- skipping.'
        } else {
            $bakT = "$codexConfigPath.bak-aa-$Timestamp"
            Copy-Item -Path $codexConfigPath -Destination $bakT -Force
            Write-Ok "Backed up ~/.codex/config.toml -> $([System.IO.Path]::GetFileName($bakT))"
            $mcpBlock = "`n[mcp_servers.aa]`ncommand = `"node`"`nargs = [`"$mcpAbsEsc`"]`n"
            [System.IO.File]::AppendAllText($codexConfigPath, $mcpBlock, $Utf8NoBom)
            Write-Ok '[mcp_servers.aa] appended to ~/.codex/config.toml'
        }
    } else {
        $tomlNew = "[mcp_servers.aa]`ncommand = `"node`"`nargs = [`"$mcpAbsEsc`"]`n"
        Write-FileNoBom -Path $codexConfigPath -Content $tomlNew
        Write-Ok 'Created ~/.codex/config.toml with [mcp_servers.aa]'
    }

} elseif ($ChosenFront -eq 'antigravity') {
    # agy -- manual guide ------------------------------------------------------
    Write-Warn 'Antigravity (agy) MCP registration is not yet standardized.'
    Write-Host ''
    Write-Host '  Manual steps to register the MCP server in agy:' -ForegroundColor Yellow
    Write-Host '  1. Open your agy MCP config file (check agy docs for the exact path).' -ForegroundColor White
    Write-Host '  2. Add the following entry under the MCP servers section:' -ForegroundColor White
    Write-Host ''
    Write-Host '       {' -ForegroundColor Cyan
    Write-Host '         "name": "aa",' -ForegroundColor Cyan
    Write-Host '         "command": "node",' -ForegroundColor Cyan
    Write-Host "         `"args`": [`"$McpScriptAbs`"]" -ForegroundColor Cyan
    Write-Host '       }' -ForegroundColor Cyan
    Write-Host ''
    Write-Host '  3. Restart agy for the change to take effect.' -ForegroundColor White
    Write-Host ''
} else {
    Write-Warn "Unknown front CLI '$ChosenFront' -- MCP registration skipped."
    Write-Info "Manually point your CLI MCP config to: node `"$McpScriptAbs`""
}

# ============================================================================
# §4.5  ENFORCEMENT HOOK & GIT HOOK WIRING
# ============================================================================
Write-Host ''
if (-not $SkipHooks) {
    Write-Step 'Section 4.5: Enforcement Hook & Git Hook Wiring'

    function Ensure-JsonHookEntry {
        param([string]$Path, [hashtable[]]$Entries)

        $exists = Test-Path -LiteralPath $Path
        $settings = [PSCustomObject]@{}
        if ($exists) {
            $raw = Get-Content -LiteralPath $Path -Raw -Encoding utf8
            if ($raw -notmatch '^\s*\{') { throw 'Expected a settings JSON object.' }
            $settings = $raw | ConvertFrom-Json
        }
        $changed = $false
        foreach ($entry in $Entries) {
            $bucket = if ($entry.Bucket) { $entry.Bucket } else { 'hooks' }
            if ($null -eq $settings.$bucket) {
                $settings | Add-Member -NotePropertyName $bucket -NotePropertyValue ([PSCustomObject]@{}) -Force
            } elseif ($settings.$bucket -isnot [PSCustomObject]) {
                throw "Expected the settings $bucket property to be an object."
            }
            $container = $settings.$bucket
            $eventName = $entry.Event
            $groups = $container.$eventName
            if ($null -eq $groups) { $groups = @() }
            if ($groups -isnot [array]) { throw "Expected a hook array for $eventName." }

            $matchingGroups = @($groups | Where-Object { $_ -and [string]$_.matcher -ceq [string]$entry.Matcher })
            $existing = $matchingGroups | ForEach-Object { $_.hooks } | Where-Object {
                $_.type -ceq 'command' -and $_.command -ceq $entry.Command
            }
            if ($existing) { continue }

            $hook = [PSCustomObject]@{ type = 'command'; command = $entry.Command }
            $group = $matchingGroups | Where-Object { $_.hooks -is [array] } | Select-Object -First 1
            if ($group) {
                $group.hooks = @($group.hooks) + $hook
            } else {
                $group = [PSCustomObject]@{ hooks = @($hook) }
                if ($entry.Matcher) { $group | Add-Member -NotePropertyName matcher -NotePropertyValue $entry.Matcher }
                $container | Add-Member -NotePropertyName $eventName -NotePropertyValue ($groups + $group) -Force
            }
            $changed = $true
        }
        if (-not $changed) { return }

        $json = $settings | ConvertTo-Json -Depth 100
        if ($exists) {
            [System.IO.File]::Copy($Path, "$Path.bak-aa-$Timestamp", $true)
        } else {
            New-Item -ItemType Directory -Path (Split-Path -Parent $Path) -Force | Out-Null
        }
        Write-FileNoBom -Path $Path -Content $json
        Write-Ok "Enforcement hooks updated: $Path"
    }

    try {
        if ($ChosenFront -eq 'claude') {
            Ensure-JsonHookEntry -Path (Join-Path $HOME '.claude/settings.json') -Entries @(
                @{ Event = 'PreToolUse'; Matcher = 'Bash|PowerShell'; Command = ('node "{0}"' -f (Join-Path $RepoRoot 'bridge\hooks\merge-gate.mjs')) }
                @{ Event = 'PreToolUse'; Matcher = 'Edit|MultiEdit|Write|NotebookEdit'; Command = ('node "{0}"' -f (Join-Path $RepoRoot 'bridge\hooks\pm-write-guard.mjs')) }
                @{ Event = 'SessionStart'; Command = ('node "{0}"' -f (Join-Path $RepoRoot 'bridge\hooks\incident-brief.mjs')) }
                @{ Event = 'Stop'; Command = ('node "{0}"' -f (Join-Path $RepoRoot 'bridge\hooks\session-digest.mjs')) }
            )
        } elseif ($ChosenFront -eq 'antigravity') {
            Ensure-JsonHookEntry -Path (Join-Path $HOME '.gemini/config/hooks.json') -Entries @(
                @{ Bucket = 'aa-merge-review-gate'; Event = 'PreToolUse'; Matcher = 'run_command'; Command = ('node "{0}"' -f (Join-Path $RepoRoot 'bridge\hooks\agy-merge-review-gate.mjs')) }
                @{ Bucket = 'aa-pm-write-guard'; Event = 'PreToolUse'; Matcher = '^(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$'; Command = ('node "{0}"' -f (Join-Path $RepoRoot 'bridge\hooks\agy-pm-write-guard.mjs')) }
            )
        }
    } catch {
        Write-Warn "Could not wire $ChosenFront enforcement hooks: $_"
    }

    if (Test-Path -LiteralPath (Join-Path $RepoRoot '.git')) {
        try {
            & git -C $RepoRoot config core.hooksPath bridge/githooks
            if ($LASTEXITCODE -ne 0) { Write-Warn "Could not configure Git hooks (exit $LASTEXITCODE)." }
            & git -C $RepoRoot config merge.ff false
            if ($LASTEXITCODE -ne 0) { Write-Warn "Could not configure Git merge.ff (exit $LASTEXITCODE)." }
        } catch {
            Write-Warn "Could not configure Git hooks: $_"
        }
    }
} else {
    Write-Info 'Section 4.5 skipped (-SkipHooks).'
}

# ============================================================================
# §5  VALIDATION -- MCP smoke test and enforcement probe
# ============================================================================
Write-Host ''
Write-Step 'Section 5: Validating MCP server (JSON-RPC smoke test)'

$requiredTools = @('aa_hierarchy', 'aa_agents', 'aa_delegate', 'aa_review', 'aa_quota')

$initReqObj = @{
    jsonrpc = '2.0'
    id      = 1
    method  = 'initialize'
    params  = @{
        protocolVersion = '2024-11-05'
        capabilities    = @{}
        clientInfo      = @{ name = 'install-check'; version = '1' }
    }
}
$listReqObj = @{
    jsonrpc = '2.0'
    id      = 2
    method  = 'tools/list'
    params  = @{}
}
$initReq = $initReqObj | ConvertTo-Json -Compress -Depth 5
$listReq = $listReqObj | ConvertTo-Json -Compress -Depth 5

$validated    = $false
$missingTools = @()

try {
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo.FileName               = 'node'
    $proc.StartInfo.Arguments              = "`"$McpScript`""
    $proc.StartInfo.UseShellExecute        = $false
    $proc.StartInfo.RedirectStandardInput  = $true
    $proc.StartInfo.RedirectStandardOutput = $true
    $proc.StartInfo.RedirectStandardError  = $false
    $proc.StartInfo.CreateNoWindow         = $true
    $null = $proc.Start()

# DIRECT-EDIT-OK: StreamReader.Peek() on process pipes latches EOF(-1) after the
    # first drained read (verified live), so the poll loop never sees response #2.
    # ReadToEndAsync + WaitForExit is the empirically verified replacement.
    $proc.StandardInput.WriteLine($initReq)
    $proc.StandardInput.WriteLine($listReq)
    $proc.StandardInput.Close()

    $outTask = $proc.StandardOutput.ReadToEndAsync()
    if (-not $proc.WaitForExit(8000)) {
        try { $proc.Kill() } catch {}
    }
    $rawOut     = $outTask.Result
    $toolsFound = @()

    foreach ($line in ($rawOut -split "`n")) {
        $trimmed = $line.Trim()
        if ($trimmed -eq '') { continue }
        try {
            $obj = $trimmed | ConvertFrom-Json
            if ($obj.result -and $obj.result.tools) {
                foreach ($tool in $obj.result.tools) {
                    $toolsFound += $tool.name
                }
            }
        } catch {}
    }

    $missingTools = $requiredTools | Where-Object { $toolsFound -notcontains $_ }
    if ($missingTools.Count -eq 0) {
        $validated = $true
        Write-Ok "All 5 required tools present: $($requiredTools -join ', ')"
    } else {
        Write-Fail "Missing tools: $($missingTools -join ', ')"
        Write-Info "Found tools: $($toolsFound -join ', ')"
    }
} catch {
    Write-Fail "MCP smoke test failed: $_"
}

Push-Location -LiteralPath $RepoRoot
try {
    & node (Join-Path $RepoRoot 'bridge\tools\check-enforcement.mjs')
    if ($LASTEXITCODE -ne 0) { Write-Warn "Enforcement probe failed (exit $LASTEXITCODE)." }
} catch {
    Write-Warn "Enforcement probe failed: $_"
} finally {
    Pop-Location
}

# ============================================================================
# §6  SUMMARY
# ============================================================================
Write-Host ''
Write-Host '========================================' -ForegroundColor Magenta
Write-Host '          Installation Summary          ' -ForegroundColor Magenta
Write-Host '========================================' -ForegroundColor Magenta
Write-Host ''
Write-Host "  Front (PM) CLI  : $ChosenFront" -ForegroundColor White

Write-Host '  Coder chain     :' -ForegroundColor White
for ($si = 0; $si -lt $CoderChain.Count; $si++) {
    $t    = $CoderChain[$si]
    $desc = "    Tier $si : $($t.vendor)"
    if ($t.model)  { $desc += " / $($t.model)"  }
    if ($t.effort) { $desc += " [$($t.effort)]" }
    Write-Host $desc -ForegroundColor Gray
}

Write-Host "  QA reviewer     : $ChosenQaVendor / $ChosenQaModel (review_only)" -ForegroundColor White
Write-Host "  Config file     : $ConfigDst" -ForegroundColor White

if ($ChosenFront -eq 'claude') {
    Write-Host '  MCP registered  : ~/.claude.json (mcpServers.aa)' -ForegroundColor White
} elseif ($ChosenFront -eq 'codex') {
    Write-Host '  MCP registered  : ~/.codex/config.toml ([mcp_servers.aa])' -ForegroundColor White
} else {
    Write-Host '  MCP registered  : manual steps required (see above)' -ForegroundColor Yellow
}

if ($validated) {
    $mcpStatus = 'PASS (all 5 tools OK)'
    $mcpColor  = 'Green'
} else {
    $mcpStatus = 'WARN (smoke test incomplete)'
    $mcpColor  = 'Yellow'
}
Write-Host "  MCP smoke test  : $mcpStatus" -ForegroundColor $mcpColor

Write-Host ''
Write-Host '  Changed files:' -ForegroundColor White
Write-Host '    aa.config.jsonc  (generated)' -ForegroundColor Gray
if ($ChosenFront -eq 'claude')  { Write-Host '    ~/.claude.json   (mcpServers.aa merged)' -ForegroundColor Gray }
if ($ChosenFront -eq 'codex')   { Write-Host '    ~/.codex/config.toml ([mcp_servers.aa])' -ForegroundColor Gray }

Write-Host ''
Write-Host '  Next steps:' -ForegroundColor White
Write-Host "    1. Restart your front CLI ($ChosenFront)." -ForegroundColor Cyan
Write-Host '    2. The aa_hierarchy / aa_agents / aa_delegate / aa_review / aa_quota tools' -ForegroundColor Cyan
Write-Host '       will appear in the MCP tool list.' -ForegroundColor Cyan
Write-Host "    3. Delegate tasks : aa_delegate({ agent:'coder', task:'...', cwd:'...' })" -ForegroundColor Cyan
Write-Host "    4. Request review : aa_review({ cwd:'...' })" -ForegroundColor Cyan

if (-not $validated) {
    Write-Host ''
    Write-Warn 'Smoke test did not confirm all tools. Verify manually:'
    Write-Host "    node `"$McpScript`"" -ForegroundColor Yellow
    Write-Host '    Then pipe: {"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' -ForegroundColor Yellow
}
Write-Host ''
