$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'installer/Diagnostics.ps1')
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$sandbox = Join-Path $tempRoot ('haijing-diagnostics-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $sandbox -Force | Out-Null
function Assert($condition, $message) { if (-not $condition) { throw $message } }
function Get-HaijingHealth { return @{ state = 'unreachable' } }
function Get-Process { param($Name) return $null }
try {
    $steam = Join-Path $sandbox 'PersonalSecretName-Steam'
    $offline = Join-Path $sandbox 'PersonalSecretName-Offline'
    New-Item -ItemType Directory -Path (Join-Path $steam 'millennium/plugins') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $steam 'steam.exe'), 'fixture')
    $expected = Join-Path $sandbox 'expected.star'; [IO.File]::WriteAllText($expected, 'expected-plugin')
    $installed = Join-Path $steam 'millennium/plugins/local.workshop.translator.star'
    [IO.File]::WriteAllText($installed, 'expected-plugin')
    $r = Get-HaijingInstallReport -SteamPath $steam -OfflineRoot $offline -ExpectedPluginPath $expected
    Assert (($r.checks | Where-Object id -eq 'plugin').state -eq 'pass') 'Exact installed plugin was not recognized'
    Assert (($r.checks | Where-Object id -eq 'model').message -match '在线翻译仍可使用') 'Missing model was presented as total translation failure'
    Assert (($r.checks | Where-Object id -eq 'runtime').state -ne 'pass') 'A stopped Steam was reported as loaded'
    Assert (($r | ConvertTo-Json -Depth 8) -notmatch 'PersonalSecretName') 'Report leaked local user path'
    [IO.File]::WriteAllText($installed, 'different-version')
    $r = Get-HaijingInstallReport -SteamPath $steam -OfflineRoot $offline -ExpectedPluginPath $expected
    Assert (($r.checks | Where-Object id -eq 'plugin').state -eq 'warning') 'Different version was incorrectly labelled corruption'
    $model = Join-Path $offline 'models/translate-en_zh-1_9'
    New-Item -ItemType Directory -Path (Join-Path $model 'model') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $model 'model/model.bin'), 'fixture')
    $r = Get-HaijingInstallReport -SteamPath $steam -OfflineRoot $offline -ExpectedPluginPath $expected
    Assert (($r.checks | Where-Object id -eq 'model').state -ne 'pass') 'Incomplete model was reported as ready'
    [IO.File]::WriteAllText((Join-Path $model 'sentencepiece.model'), 'fixture')
    [IO.File]::WriteAllText((Join-Path $model 'model/config.json'), '{}')
    $r = Get-HaijingInstallReport -SteamPath $steam -OfflineRoot $offline -ExpectedPluginPath $expected
    Assert (($r.checks | Where-Object id -eq 'model').state -eq 'pass') 'Complete model was not recognized'
    Assert (($r.checks | Where-Object id -eq 'service').state -ne 'pass') 'Files on disk were confused with running service'
    Write-Host 'PASS: missing framework/model, exact and different plugin, partial model, stopped service, unknown runtime, privacy'
} finally {
    $resolved = [IO.Path]::GetFullPath($sandbox)
    if (-not $resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($resolved) -notlike 'haijing-diagnostics-*') { throw 'Unsafe cleanup' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
