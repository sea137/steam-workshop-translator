[CmdletBinding()]
param([string]$SteamPath, [string]$OfflineRoot, [switch]$AsJson, [switch]$ExportReport, [string]$ReportPath)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'installer/Diagnostics.ps1')
if (-not $OfflineRoot) { $OfflineRoot = Join-Path $env:LOCALAPPDATA 'HaijingTools/offline' }
$report = Get-HaijingInstallReport -SteamPath $SteamPath -OfflineRoot $OfflineRoot -ExpectedPluginPath (Join-Path $PSScriptRoot 'workshop-translator.star')
$json = $report | ConvertTo-Json -Depth 8
if ($AsJson) { Write-Output $json }
else {
    Write-Host '海京Tools 0.4.0 安装体检（只读）'
    $labels = @{ pass = '通过'; pending = '待确认'; warning = '注意'; fail = '失败' }
    foreach ($check in $report.checks) {
        Write-Host ('[{0}] {1}' -f $labels[$check.state], $check.message)
        Write-Host ('    下一步：' + $check.next)
    }
    Write-Host $report.notice
    Write-Host '需要反馈？运行「导出诊断报告.cmd」，附上实际错误截图。'
}
if ($ExportReport -or $ReportPath) {
    if (-not $ReportPath) { $ReportPath = Join-Path $PSScriptRoot ('海京Tools-诊断报告-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json') }
    try {
        $ReportPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ReportPath)
        New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($ReportPath)) -Force | Out-Null
        [IO.File]::WriteAllText($ReportPath, $json, [Text.UTF8Encoding]::new($true))
    }
    catch { throw '诊断报告保存失败。请将安装包解压到可写目录后重试。' }
    if (-not $AsJson) { Write-Host ('诊断报告已保存：' + $ReportPath); Write-Host '发送前仍请自行检查内容，并遮住截图中的个人信息。' }
}
