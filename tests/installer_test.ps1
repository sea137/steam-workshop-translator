$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$sandbox = Join-Path $tempRoot ('haijing-install-' + [guid]::NewGuid().ToString('N'))
$previousLocal = $env:LOCALAPPDATA
function Get-Process { param($Name) return $null }
try {
    $steam = Join-Path $sandbox 'Steam'
    $env:LOCALAPPDATA = Join-Path $sandbox 'Local'
    New-Item -ItemType Directory -Path (Join-Path $steam 'millennium/lib') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $steam 'millennium/plugins') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $steam 'steam.exe'), 'fixture')
    [IO.File]::WriteAllText((Join-Path $steam 'millennium/lib/millennium.dll'), 'existing-framework')
    $plugin = Join-Path $steam 'millennium/plugins/local.workshop.translator.star'
    [IO.File]::WriteAllText($plugin, 'old-plugin')
    [IO.File]::WriteAllText((Join-Path $steam 'millennium/plugins/other.star'), 'other-plugin')
    $model = Join-Path $env:LOCALAPPDATA 'HaijingTools/offline/models/translate-en_zh-1_9/model'
    New-Item -ItemType Directory -Path $model -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $model 'model.bin'), 'preserve-model')
    & (Join-Path $root 'Install.ps1') -SteamPath $steam -WhatIf
    if ([IO.File]::ReadAllText($plugin) -ne 'old-plugin') { throw 'WhatIf wrote plugin' }
    & (Join-Path $root 'Install.ps1') -SteamPath $steam
    if ((Get-FileHash -LiteralPath $plugin).Hash -ne (Get-FileHash -LiteralPath (Join-Path $root 'workshop-translator.star')).Hash) { throw 'Installed plugin mismatch' }
    if ([IO.File]::ReadAllText((Join-Path $model 'model.bin')) -ne 'preserve-model') { throw 'Existing model overwritten' }
    if ([IO.File]::ReadAllText((Join-Path $steam 'millennium/plugins/other.star')) -ne 'other-plugin') { throw 'Other plugin modified' }
    if (-not (Get-ChildItem -LiteralPath (Split-Path $plugin) -Filter '*.bak')) { throw 'Missing rollback backup' }
    $summary = Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA 'HaijingTools/installer/last-install-summary.txt') -Raw
    if ($summary -notmatch '启用「海京Tools」' -or $summary -notmatch '仍待实际确认') { throw 'Summary falsely claims runtime success or omits activation' }
    Write-Host 'PASS: installer WhatIf, verified upgrade, backup, model preservation, other plugins, persistent activation summary'
} finally {
    $env:LOCALAPPDATA = $previousLocal
    $resolved = [IO.Path]::GetFullPath($sandbox)
    if (-not $resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($resolved) -notlike 'haijing-install-*') { throw 'Unsafe cleanup' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
