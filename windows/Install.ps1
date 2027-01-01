#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$Checkout,
    [ValidateSet('standard','review')][string]$Profile = 'standard',
    [string]$TimeZone,
    [switch]$ReadOnly,
    [switch]$AllowSharing,
    [switch]$AllowDeletion
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'This installer requires Windows.' }
if ($ReadOnly -and ($AllowSharing -or $AllowDeletion)) { throw 'Conflicting permissions.' }
if (!$Checkout) { $Checkout = Join-Path $PSScriptRoot '..\..\Planora' }
$checkoutPath = (Get-Item -LiteralPath $Checkout).FullName
if (![IO.File]::Exists((Join-Path $checkoutPath 'Start-Planora-Local.ps1'))) { throw 'Select the Planora checkout with -Checkout.' }
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$npm = Join-Path (Split-Path $node) 'node_modules\npm\bin\npm-cli.js'
if (![IO.File]::Exists($npm)) { throw 'Install Node with npm.' }
if ([version](& $node -p 'process.versions.node') -lt [version]'22.18.0') { throw 'Node 22.18 or newer is required.' }
if (!$TimeZone) { $TimeZone = & $node -p 'Intl.DateTimeFormat().resolvedOptions().timeZone' }
& $node -e 'new Intl.DateTimeFormat(undefined,{timeZone:process.argv[1]})' -- $TimeZone
if ($LASTEXITCODE) { throw 'Invalid IANA time zone.' }
$base = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Planora'
$homePath = Join-Path $base 'Mcp'
$releases = Join-Path $homePath 'releases'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
foreach ($path in @($base,$homePath,$releases)) {
    if (![IO.Directory]::Exists($path)) {
        [void][IO.Directory]::CreateDirectory($path)
        if ($path -eq $homePath) {
            # No other desktop or sandbox account should inherit the channel ticket.
            $acl = [Security.AccessControl.DirectorySecurity]::new()
            $acl.SetAccessRuleProtection($true,$false)
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                $user,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
            Set-Acl -LiteralPath $path -AclObject $acl
        }
    }
    if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected installation directory.' }
    if ($path -ne $base) {
        $rules = (Get-Acl -LiteralPath $path).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        foreach ($rule in $rules) {
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $user) {
                throw 'Expected a private user directory. Check permissions before continuing.'
            }
        }
    }
}
$config = Join-Path $homePath 'installation.json'
if ([IO.File]::Exists($config)) {
    $old = [IO.File]::ReadAllText($config) | ConvertFrom-Json
    if ($old.checkout -ne $checkoutPath) { throw 'This profile is already bound to another checkout.' }
}
$release = [guid]::NewGuid().ToString('N')
$target = Join-Path $releases $release
[void][IO.Directory]::CreateDirectory($target)
foreach ($file in 'package.json','package-lock.json') {
    Copy-Item -LiteralPath (Join-Path $repo $file) -Destination $target
}
# Compile only the tracked entry points configured by tsconfig. No postinstall hooks.
& $node (Join-Path $repo 'node_modules\typescript\bin\tsc') -p (Join-Path $repo 'tsconfig.json') --outDir (Join-Path $target 'dist')
if ($LASTEXITCODE) { throw 'Compilation failed. Run npm ci --ignore-scripts in Planora-MCP first.' }
Push-Location -LiteralPath $target
try {
    & $node $npm ci --omit=dev --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Could not install pinned runtime dependencies.' }
} finally { Pop-Location }
$entry = Join-Path $target 'dist\local.js'
& $node $entry provision
if ($LASTEXITCODE) { throw 'Could not provision the local Dot signing key.' }
$permissions = @('read')
if (!$ReadOnly) { $permissions += @('write','comment') }
if ($AllowSharing) { $permissions += 'share' }
if ($AllowDeletion) { $permissions += 'delete' }
$metadata = [ordered]@{
    checkout = $checkoutPath
    release = $release
    node = $node
    entrySha256 = (Get-FileHash -LiteralPath $entry).Hash
    publicSha256 = (Get-FileHash -LiteralPath (Join-Path $homePath 'dot-public.pem')).Hash
    profile = $Profile.ToLowerInvariant()
    permissions = $permissions
    timeZone = $TimeZone
}
function Publish-ProfileFile([string]$Path, [string]$Content) {
    $pending = "$Path.$release.tmp"
    [IO.File]::WriteAllText($pending,$Content,[Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($Path)) {
        $backup = "$Path.$release.bak"
        [IO.File]::Copy($Path,$backup,$false)
        if ((Get-FileHash -LiteralPath $Path).Hash -ne (Get-FileHash -LiteralPath $backup).Hash) { throw 'Backup mismatch.' }
        [IO.File]::Replace($pending,$Path,"$backup.original")
    } else { [IO.File]::Move($pending,$Path) }
}
Publish-ProfileFile (Join-Path $homePath 'bridge.cjs') ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'bridge.cjs')))
Publish-ProfileFile $config ($metadata | ConvertTo-Json)
Write-Host "Installed Planora MCP ($($permissions -join ', '), $TimeZone). Restart Planora and MCP clients."
Write-Host "Use node with the stdio entry point at $(Join-Path $homePath 'bridge.cjs')"
