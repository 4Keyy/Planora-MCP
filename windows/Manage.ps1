#requires -Version 5.1
[CmdletBinding()]
param([ValidateSet('Connect','Disconnect','Status')][string]$Action = 'Status')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Planora\Mcp'
$cfg = [IO.File]::ReadAllText((Join-Path $root 'installation.json')) | ConvertFrom-Json
if ($cfg.release -cnotmatch '^[a-f0-9]{32}$' -or
    [IO.Path]::GetFileName($cfg.node) -ne 'node.exe' -or ![IO.Path]::IsPathRooted($cfg.node)) {
    throw 'Invalid MCP installation.'
}
$dist = Join-Path $root "releases\$($cfg.release)\dist"
if ($Action -eq 'Status') { & $cfg.node --disable-warning=ExperimentalWarning (Join-Path $dist 'local.js') status }
else { & $cfg.node --disable-warning=ExperimentalWarning (Join-Path $dist 'link.js') $Action.ToLowerInvariant() }
if ($LASTEXITCODE) { exit $LASTEXITCODE }
