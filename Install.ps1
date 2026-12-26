[CmdletBinding(SupportsShouldProcess)]
param([string]$SteamPath, [switch]$InstallFramework, [string]$FrameworkArchivePath)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'installer/Common.ps1')
. (Join-Path $PSScriptRoot 'installer/Download.ps1')
$stage = '识别 Steam 目录'
try {
    $SteamPath = Resolve-HaijingSteamPath $SteamPath
    if (-not (Test-Path -LiteralPath (Join-Path $SteamPath 'steam.exe'))) { throw '所选目录没有 steam.exe。' }
    $pluginSource = Join-Path $PSScriptRoot 'workshop-translator.star'
    if (-not (Test-Path -LiteralPath $pluginSource)) { throw '缺少 workshop-translator.star，请完整解压安装包。' }
    $frameworkFile = Join-Path $SteamPath 'millennium\lib\millennium.dll'
    $pluginDir = Join-Path $SteamPath 'millennium\plugins'
    $pluginTarget = Join-Path $pluginDir 'local.workshop.translator.star'
    if (-not $WhatIfPreference -and (Get-Process steam -ErrorAction SilentlyContinue)) {
        throw '请先从 Steam 菜单选择「退出」，然后重新运行安装程序。安装程序不会强制结束 Steam。'
    }
    if (-not (Test-Path -LiteralPath $frameworkFile)) {
        if (-not $InstallFramework) { throw '需要先安装 Millennium 3.6.3 或更新版。也可运行 Install.cmd 安装本插件及框架。' }
        if (Test-Path -LiteralPath (Join-Path $SteamPath 'wsock32.dll')) {
            throw '发现已有 wsock32.dll，但未找到 Millennium。为避免覆盖其他插件，请先检查该文件来源。'
        }
        if ($PSCmdlet.ShouldProcess($SteamPath, '下载并安装官方 Millennium 3.6.3 框架')) {
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $stage = '下载并校验 Millennium 框架'
            $cache = Join-Path $env:LOCALAPPDATA 'HaijingTools/downloads'
            $archive = Join-Path $cache 'millennium-v3.6.3-windows-x86_64.zip'
            $expected = 'D0363F4AA5BFA44AECF4643FE5AF8FC35055D126A940FB46EF9158A4C261463D'
            if ($FrameworkArchivePath) {
                $archive = [IO.Path]::GetFullPath($FrameworkArchivePath)
                if ((Get-HaijingFileHash $archive) -ne $expected) { throw '手动框架压缩包校验失败。需要官方 Millennium 3.6.3 Windows x86_64 ZIP。' }
            } else {
                Get-HaijingVerifiedDownload -Urls @('https://github.com/SteamClientHomebrew/Millennium/releases/download/v3.6.3/millennium-v3.6.3-windows-x86_64.zip') -Destination $archive -Sha256 $expected -Label 'Millennium 3.6.3 框架'
            }
            $stage = '安装 Millennium 框架'
            $staging = Join-Path ([IO.Path]::GetTempPath()) ('HaijingFramework-' + [guid]::NewGuid().ToString('N'))
            New-Item -ItemType Directory -Path $staging -Force | Out-Null
            $expanded = Join-Path $staging 'expanded'
            Expand-Archive -LiteralPath $archive -DestinationPath $expanded
            foreach ($item in Get-ChildItem -LiteralPath $expanded) {
                Copy-Item -LiteralPath $item.FullName -Destination $SteamPath -Recurse -Force
            }
            Write-Host 'Millennium 3.6.3 已安装。' -ForegroundColor Green
        }
    }
    $stage = '复制并校验海京Tools插件'
    if ($PSCmdlet.ShouldProcess($pluginTarget, '安装海京Tools 0.4.0')) {
        New-Item -ItemType Directory -Path $pluginDir -Force | Out-Null
        if (Test-Path -LiteralPath $pluginTarget) {
            Copy-Item -LiteralPath $pluginTarget -Destination ($pluginTarget + '.' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.bak')
        }
        Copy-Item -LiteralPath $pluginSource -Destination $pluginTarget -Force
        if ((Get-HaijingFileHash $pluginSource) -ne (Get-HaijingFileHash $pluginTarget)) { throw '插件复制后校验失败。' }
        $offlineRoot = Join-Path $env:LOCALAPPDATA 'HaijingTools\offline'
        if (Test-Path -LiteralPath (Join-Path $offlineRoot 'models\translate-en_zh-1_9\model\model.bin')) {
            foreach ($name in @('Start-Offline.ps1','Start-OnDemand.ps1','Stop-Offline.ps1','server.py','start_service.py')) {
                Copy-Item -LiteralPath (Join-Path (Join-Path $PSScriptRoot 'offline') $name) -Destination (Join-Path $offlineRoot $name) -Force
            }
        }
    Write-HaijingSummary -Heading '[已安装文件 / 还需要启用] 海京Tools 0.4.0' -Lines @(
            '下一步只做这件事：启动 Steam → 左上角 Steam → Millennium → Plugins → 启用「海京Tools」。',
        '然后打开工坊或更新公告，确认海京翻译工具面板显示 0.4.0，再翻译一段。',
            '文件复制与哈希校验通过；Steam 是否加载框架、插件是否启用仍待实际确认。',
            '需要本地模型：首次运行「安装离线翻译.cmd」，含模型包仍需联网配置运行环境。',
            '没有面板或翻译失败：运行「体检.cmd」；需要反馈时运行「导出诊断报告.cmd」。',
            'Steam 打不开：先完全退出 Steam，运行「Steam打不开-先点我-停用海京Tools.cmd」，再测试。'
        ) -Save
    }
} catch {
    Write-HaijingSummary -Heading '[失败] 安装没有完成' -Lines @(
        ('失败阶段：' + $stage), ('原因：' + $_.Exception.Message),
        '先按上方原因处理，再运行 Install.cmd。可运行「体检.cmd」查看缺少的组件。',
        '不要重装 Steam；启动异常先用「Steam打不开-先点我-停用海京Tools.cmd」隔离本插件。',
        '反馈时附完整错误截图与诊断报告；请遮住账号、邮箱和密钥。'
    ) -Save
    exit 1
}
