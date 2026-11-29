function Resolve-HaijingSteamPath([string]$SteamPath) {
    if ($SteamPath) {
        $resolved = [IO.Path]::GetFullPath($SteamPath)
        if (Test-Path -LiteralPath (Join-Path $resolved 'steam.exe')) { return $resolved }
        throw '所选目录没有 steam.exe。请使用 -SteamPath 指定 Steam 安装目录。'
    }
    foreach ($entry in @(
        @('HKCU:\Software\Valve\Steam', 'SteamPath'),
        @('HKLM:\SOFTWARE\WOW6432Node\Valve\Steam', 'InstallPath'),
        @('HKLM:\SOFTWARE\Valve\Steam', 'InstallPath')
    )) {
        try {
            $candidate = (Get-ItemProperty -LiteralPath $entry[0] -ErrorAction Stop).($entry[1])
            if ($candidate -and (Test-Path -LiteralPath (Join-Path $candidate 'steam.exe'))) { return [IO.Path]::GetFullPath($candidate) }
        } catch { }
    }
    throw '没有找到 Steam。请先安装 Steam；已有安装时，用 -SteamPath 指定安装目录。'
}

function Get-HaijingFileHash([string]$Path) {
    $stream = [IO.File]::OpenRead([IO.Path]::GetFullPath($Path))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
    finally { $sha.Dispose(); $stream.Dispose() }
}

function Test-HaijingModel([string]$OfflineRoot) {
    $base = Join-Path $OfflineRoot 'models/translate-en_zh-1_9'
    foreach ($name in @('model/model.bin', 'model/config.json', 'sentencepiece.model')) {
        $file = Join-Path $base $name
        if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or (Get-Item -LiteralPath $file).Length -eq 0) { return $false }
    }
    return $true
}

function Write-HaijingSummary([string]$Heading, [string[]]$Lines, [switch]$Save) {
    $text = @('', '==================================================', $Heading, '==================================================') + $Lines
    $text | ForEach-Object { Write-Host $_ }
    if ($Save) {
        try {
            $directory = Join-Path $env:LOCALAPPDATA 'HaijingTools/installer'
            New-Item -ItemType Directory -Path $directory -Force | Out-Null
            $path = Join-Path $directory 'last-install-summary.txt'
            [IO.File]::WriteAllLines($path, [string[]]$text, [Text.UTF8Encoding]::new($true))
            Write-Host ('安装摘要已保存：' + $path)
        } catch { Write-Host '摘要文件保存失败；上方结果仍可截图。' }
    }
}
