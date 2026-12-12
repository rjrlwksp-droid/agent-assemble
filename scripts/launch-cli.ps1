param([string]$Target = 'agy')
$env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')
$env:AA_CLI_FAILOVER = '1'
aa workers
aa cli $Target
