. (Join-Path $PSScriptRoot 'Common.ps1')

function Get-HaijingHealth([int]$Port = 17653) {
    Add-Type -AssemblyName System.Net.Http
    $handler = [Net.Http.HttpClientHandler]::new(); $handler.UseProxy = $false; $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler); $client.Timeout = [TimeSpan]::FromSeconds(2)
    try {
        $response = $client.GetAsync(('http://127.0.0.1:{0}/health' -f $Port)).GetAwaiter().GetResult()
        try {
            $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            try { $data = $body | ConvertFrom-Json -ErrorAction Stop } catch { return @{ state = 'foreign' } }
            if ($response.IsSuccessStatusCode -and $data.ok -eq $true -and $data.service -eq 'HaijingToolsOffline') {
                return @{ state = 'ready'; version = $data.version }
            }
            return @{ state = 'foreign' }
        } finally { $response.Dispose() }
    } catch { return @{ state = 'unreachable' } }
    finally { $client.Dispose(); $handler.Dispose() }
}

function Get-HaijingInstallReport([string]$SteamPath, [string]$OfflineRoot, [string]$ExpectedPluginPath) {
    $checks = [Collections.Generic.List[object]]::new()
    function Add-Check($id, $state, $message, $next) {
        $checks.Add([pscustomobject]@{ id = $id; state = $state; message = $message; next = $next })
    }
    $steam = $null
    try { $steam = Resolve-HaijingSteamPath $SteamPath; Add-Check 'steam' 'pass' '已找到 Steam 安装目录。' '继续检查框架与插件。' }
    catch { Add-Check 'steam' 'fail' '没有找到有效的 Steam 安装目录。' '先安装 Steam；或运行 Check-Install.ps1 -SteamPath 指定目录。' }
    if ($steam) {
        $dll = Join-Path $steam 'millennium/lib/millennium.dll'
        if (Test-Path -LiteralPath $dll) {
            $raw = (Get-Item -LiteralPath $dll).VersionInfo.ProductVersion
            if ($raw -match '(\d+\.\d+\.\d+)') {
                $version = $Matches[1]
                if ([version]$version -ge [version]'3.6.2') { Add-Check 'framework' 'pass' ('Millennium 文件版本：' + $version + '；尚不代表已加载。') '在 Steam 菜单确认 Millennium 入口。' }
                else { Add-Check 'framework' 'warning' ('Millennium 文件版本较旧：' + $version) '按官方说明更新框架，再运行体检；不要覆盖不明来源的 DLL。' }
            } else { Add-Check 'framework' 'warning' '存在框架文件，但版本无法识别。' '在 Steam → Millennium 中核对版本；无法进入时参考启动排障。' }
        } else { Add-Check 'framework' 'fail' '没有找到 Millennium 框架文件。' '退出 Steam，运行 Install.cmd；下载失败可使用官方框架压缩包手动安装。' }
        $plugin = Join-Path $steam 'millennium/plugins/local.workshop.translator.star'
        if (Test-Path -LiteralPath $plugin) {
            if ($ExpectedPluginPath -and (Test-Path -LiteralPath $ExpectedPluginPath)) {
                if ((Get-HaijingFileHash $plugin) -eq (Get-HaijingFileHash $ExpectedPluginPath)) { Add-Check 'plugin' 'pass' '已安装插件与当前安装包一致。' '启动 Steam，在 Millennium → Plugins 中确认启用海京Tools。' }
                else { Add-Check 'plugin' 'warning' '已安装插件与当前安装包不同；可能是其他版本，不等于文件损坏。' '核对面板版本；需要升级时退出 Steam，运行当前包 Install.cmd。' }
            } else { Add-Check 'plugin' 'pending' '存在插件文件，但缺少包内文件用于比对。' '从完整解压的安装包运行体检。' }
        } elseif (Test-Path -LiteralPath ($plugin + '.haijing-disabled')) { Add-Check 'plugin' 'pending' '海京Tools 当前已停用，并保留备份。' '确认 Steam 可启动后，可运行「恢复海京Tools.cmd」。' }
        else { Add-Check 'plugin' 'fail' '没有找到海京Tools插件。' '退出 Steam，运行 Install.cmd。' }
        $process = Get-Process steam -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($process) {
            $loaded = $false
            try { $loaded = @($process.Modules | Where-Object { $_.FileName -and [IO.Path]::GetFullPath($_.FileName) -eq [IO.Path]::GetFullPath($dll) }).Count -gt 0 } catch { }
            if ($loaded) { Add-Check 'runtime' 'pass' 'Steam 进程已加载 Millennium；插件启用状态仍待确认。' '打开工坊或新闻，确认海京翻译工具面板与版本，再翻译一段。' }
            else { Add-Check 'runtime' 'pending' 'Steam 正在运行，但未能确认 Millennium 已加载。' '查看 Steam 菜单是否有 Millennium；无入口时完全退出后重启，再看启动排障。' }
        } else { Add-Check 'runtime' 'pending' 'Steam 未运行，尚未验证框架加载和插件启用。' '启动 Steam → Millennium → Plugins → 启用海京Tools，再打开工坊。' }
    }
    if (Test-HaijingModel $OfflineRoot) { Add-Check 'model' 'pass' '英中模型的必要文件已存在；推理能力还需实际翻译确认。' '选择本地模型翻译一段。' }
    else { Add-Check 'model' 'pending' '本地模型缺失或不完整；在线翻译仍可使用。' '需要本地翻译时，运行「安装离线翻译.cmd」；不要因服务停止就重复下载模型。' }
    $python = Join-Path $OfflineRoot 'venv/Scripts/python.exe'
    if (Test-Path -LiteralPath $python) { Add-Check 'python' 'pending' '私有 Python 文件存在；只读体检不会执行它，依赖是否可用待确认。' '点击本地翻译检查服务；失败时运行「安装离线翻译.cmd」补齐环境。' }
    else { Add-Check 'python' 'pending' '私有运行环境未找到；在线翻译仍可使用。' '运行「安装离线翻译.cmd」配置运行环境，首次需要联网。' }
    $health = Get-HaijingHealth
    if ($health.state -eq 'ready') { Add-Check 'service' 'pass' '本地服务已响应海京Tools健康检查。' '选择本地模型翻译一段，确认推理结果。' }
    elseif ($health.state -eq 'foreign') { Add-Check 'service' 'warning' '本地端口有响应，但不是可确认的海京Tools服务。' '不要结束不明进程；运行「启动离线翻译.cmd」查看端口冲突提示。' }
    else { Add-Check 'service' 'pending' '本地服务暂未响应；不代表模型丢失。' '已完成首次安装时，点击本地翻译会检查并启动服务，也可运行「启动离线翻译.cmd」。' }
    Add-Check 'network' 'pending' '本体检不检测公网、302 或加速器，不判断 DNS 故障归因。' 'DNS 出错请提供实际域名、完整截图及网络工具情况，按 docs/TROUBLESHOOTING.md 对照排查。'
    return [pscustomobject]@{ schema = 1; toolVersion = '0.4.2'; checks = $checks.ToArray();
        notice = '只读检查；报告不包含本机路径、账号、进程命令行、代理配置、日志或页面内容。文件就位不等于插件已启用，服务健康不等于本次翻译必定成功。' }
}
