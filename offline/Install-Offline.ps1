[CmdletBinding()]
param([string]$ModelPath)
$ErrorActionPreference = 'Stop'
$packageRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $packageRoot 'installer/Common.ps1')
. (Join-Path $packageRoot 'installer/Download.ps1')
$offlineRoot = Join-Path $env:LOCALAPPDATA 'HaijingTools/offline'
$stage = '准备离线安装'
try {
    if (-not [Environment]::Is64BitOperatingSystem) { throw '离线翻译需要 64 位 Windows。' }
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Write-Host '含模型包已经带有英中模型；首次仍需联网配置 uv、Python 和推理依赖。'
    Write-Host '已有完整模型会保留；下载失败后重新运行，可复用缓存并尝试续传。'
    New-Item -ItemType Directory -Path $offlineRoot -Force | Out-Null
    $venvRoot = Join-Path $offlineRoot 'venv'
    $pythonExe = Join-Path $venvRoot 'Scripts/python.exe'
    $engineReady = $false
    if (Test-Path -LiteralPath $pythonExe) {
        $previousErrorAction = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            & $pythonExe -c "import ctranslate2, sentencepiece; assert ctranslate2.__version__ == '4.8.3'; assert sentencepiece.__version__ == '0.2.2'" 2>$null
            $engineReady = ($LASTEXITCODE -eq 0)
        } finally { $ErrorActionPreference = $previousErrorAction }
    }
    if (-not $engineReady) {
        $stage = '1/4 下载并校验 uv 安装工具'
        Write-Host ('阶段 ' + $stage)
        $uvZip = Join-Path $offlineRoot 'uv.zip'
        Get-HaijingVerifiedDownload -Urls @('https://github.com/astral-sh/uv/releases/download/0.13.5/uv-x86_64-pc-windows-msvc.zip') -Destination $uvZip -Sha256 'A38B8D1902B7CFBC76B423BA1BB456F623F42064CDC72628B6075B89AFD1019A' -Label 'uv 安装工具'
        $uvRoot = Join-Path $offlineRoot 'uv'
        Expand-Archive -LiteralPath $uvZip -DestinationPath $uvRoot -Force
        $uvExe = (Get-ChildItem -LiteralPath $uvRoot -Filter uv.exe -Recurse | Select-Object -First 1).FullName
        if (-not $uvExe) { throw '未找到 uv.exe。请重新运行安装。' }
        $env:UV_PYTHON_INSTALL_DIR = Join-Path $offlineRoot 'python'
        $env:UV_CACHE_DIR = Join-Path $offlineRoot 'download-cache'
        $env:UV_HTTP_RETRIES = '3'; $env:UV_HTTP_TIMEOUT = '60'
        $stage = '2/4 配置私有 Python 与推理依赖（此阶段也可能联网下载）'
        Write-Host ('阶段 ' + $stage)
        if (-not (Test-Path -LiteralPath $pythonExe)) {
            & $uvExe venv --python 3.11 --managed-python $venvRoot
            if ($LASTEXITCODE -ne 0) {
                $managedPython = Get-ChildItem -LiteralPath $env:UV_PYTHON_INSTALL_DIR -Filter python.exe -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.Directory.Name -match '^cpython-3\.11\.' } | Select-Object -First 1
                if ($managedPython) { & $uvExe venv --python $managedPython.FullName $venvRoot }
            }
            if ($LASTEXITCODE -ne 0) { throw 'Python 环境配置失败。检查连接后重新运行；已下载缓存会保留。' }
        }
        & $uvExe pip install --python $pythonExe --only-binary :all: 'ctranslate2==4.8.3' 'sentencepiece==0.2.2'
        if ($LASTEXITCODE -ne 0) { throw '推理依赖下载或安装失败。检查连接后重新运行；uv 下载缓存会保留。' }
    } else { Write-Host '阶段 1/4、2/4：已有可用运行环境，直接复用。' }
    $stage = '3/4 配置英中模型'
    Write-Host ('阶段 ' + $stage)
    if (Test-HaijingModel $offlineRoot) { Write-Host '已有完整模型文件，保留原模型，不重复下载或解压。' }
    else {
        if (-not $ModelPath) {
            $bundled = Join-Path $packageRoot 'models/translate-en_zh-1_9.argosmodel'
            if (Test-Path -LiteralPath $bundled) { $ModelPath = $bundled }
        }
        $modelFile = Join-Path $offlineRoot 'translate-en_zh-1_9.argosmodel'
        $modelHash = '433E7C4F034D87FBE2353161E05F18646D7999452F801A4E1F0378522B9850AB'
        if ($ModelPath) {
            if ((Get-HaijingFileHash $ModelPath) -ne $modelHash) { throw '模型压缩包校验失败。需要官方英中 1.9 模型，已有安装文件保持原样。' }
            if ([IO.Path]::GetFullPath($ModelPath) -ne [IO.Path]::GetFullPath($modelFile)) { Copy-Item -LiteralPath $ModelPath -Destination $modelFile -Force }
        } else {
            Get-HaijingVerifiedDownload -Urls @('https://github.com/sea137/steam-workshop-translator/releases/download/v0.3.8/translate-en_zh-1_9.argosmodel','https://argos-net.com/v1/translate-en_zh-1_9.argosmodel') -Destination $modelFile -Sha256 $modelHash -Label '英中离线模型'
        }
        $zipFile = Join-Path $offlineRoot 'model.zip'
        Copy-Item -LiteralPath $modelFile -Destination $zipFile -Force
        Expand-Archive -LiteralPath $zipFile -DestinationPath (Join-Path $offlineRoot 'models') -Force
        if (-not (Test-HaijingModel $offlineRoot)) { throw '模型解压不完整。请保留错误截图，重新运行安装。' }
    }
    $stage = '4/4 更新辅助文件并启动服务'
    Write-Host ('阶段 ' + $stage)
    foreach ($name in @('server.py','Start-Offline.ps1','Start-OnDemand.ps1','start_service.py','Stop-Offline.ps1')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $offlineRoot $name) -Force
    }
    & (Join-Path $PSScriptRoot 'Start-Offline.ps1')
    if ($LASTEXITCODE -ne 0) { throw '文件已就位，但服务启动未成功。运行「体检.cmd」和「启动离线翻译.cmd」查看状态。' }
    Write-HaijingSummary -Heading '[离线环境已就位] 请实际翻译确认' -Lines @(
        '打开工坊或更新公告，选择「本地模型 → 翻译本页」。',
        '本地推理无需联网；轻量英中模型可能误译术语，请保留原文对照。',
        '失败时运行「体检.cmd」，并附完整截图与「导出诊断报告.cmd」生成的报告。'
    ) -Save
} catch {
    Write-HaijingSummary -Heading '[离线安装未完成]' -Lines @(
        ('失败阶段：' + $stage), ('原因：' + $_.Exception.Message),
        '检查连接后重新运行；已校验下载和原模型会保留。不要删除整个离线目录。',
        '暂时也可选择 Google / MyMemory 在线翻译；公共接口可能限流。',
        '需要反馈时附完整错误截图与诊断报告。'
    ) -Save
    exit 1
}
