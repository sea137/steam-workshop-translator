# Shared by framework and offline installers. Verified files are reused; unfinished
# responses stay in .part files. A resumed response must agree with the requested range.
. (Join-Path $PSScriptRoot 'Common.ps1')
function Get-HaijingVerifiedDownload {
    param([string[]]$Urls, [string]$Destination, [string]$Sha256, [string]$Label = '安装组件')
    if (Test-Path -LiteralPath $Destination -PathType Leaf) {
        if ((Get-HaijingFileHash $Destination) -eq $Sha256) { Write-Host ($Label + '：复用已校验文件。'); return }
    }
    Add-Type -AssemblyName System.Net.Http
    $Destination = [IO.Path]::GetFullPath($Destination)
    New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($Destination)) -Force | Out-Null
    $part = $Destination + '.part'; $metaFile = $part + '.json'; $lastReason = '连接未完成'
    foreach ($url in $Urls) {
        $uri = [uri]$url
        if ($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and $uri.Host -in @('127.0.0.1','localhost'))) { throw '下载源必须使用 HTTPS。' }
        for ($attempt = 1; $attempt -le 2; $attempt++) {
            $offset = 0; $meta = $null
            try { $meta = Get-Content -LiteralPath $metaFile -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop } catch { }
            if ($meta -and $meta.url -eq $url -and (Test-Path -LiteralPath $part)) { $offset = (Get-Item -LiteralPath $part).Length }
            $handler = [Net.Http.HttpClientHandler]::new(); $handler.UseProxy = ($attempt -eq 1)
            $client = [Net.Http.HttpClient]::new($handler); $client.Timeout = [TimeSpan]::FromSeconds(60)
            $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, $uri)
            $response = $null; $inputStream = $null; $output = $null
            try {
                if ($offset -gt 0) {
                    $request.Headers.Range = [Net.Http.Headers.RangeHeaderValue]::new([long]$offset, $null)
                    if ($meta.etag) { [void]$request.Headers.TryAddWithoutValidation('If-Range', [string]$meta.etag) }
                    elseif ($meta.modified) { [void]$request.Headers.TryAddWithoutValidation('If-Range', [string]$meta.modified) }
                }
                Write-Host ('{0}：第 {1} 次连接，已有 {2:N1} MiB；{3}。' -f $Label, $attempt, ($offset / 1MB), $(if ($attempt -eq 1) { '使用默认连接' } else { '仅本次尝试直连' }))
                $response = $client.SendAsync($request, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
                $code = [int]$response.StatusCode
                if ($code -eq 416) {
                    if ($offset -gt 0 -and (Get-HaijingFileHash $part) -eq $Sha256) {
                        Move-Item -LiteralPath $part -Destination $Destination -Force
                        if (Test-Path -LiteralPath $metaFile) { Remove-Item -LiteralPath $metaFile -Force }
                        return
                    }
                    if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
                    if (Test-Path -LiteralPath $metaFile) { Remove-Item -LiteralPath $metaFile -Force }
                    throw '已有断点不适用，下一次从头下载'
                }
                if ($code -notin @(200,206)) { throw ('服务器返回 HTTP ' + $code) }
                if ($code -eq 206) {
                    $range = $response.Content.Headers.ContentRange
                    if (-not $range -or $range.From -ne $offset) { throw '服务器续传范围不匹配，已拒绝拼接' }
                } else { $offset = 0 } # Server ignored Range or changed its entity: restart safely.
                $entity = @{ url = $url; etag = [string]$response.Headers.ETag; modified = [string]$response.Content.Headers.LastModified }
                [IO.File]::WriteAllText($metaFile, ($entity | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
                $mode = if ($offset -gt 0) { [IO.FileMode]::Append } else { [IO.FileMode]::Create }
                $output = [IO.File]::Open($part, $mode, [IO.FileAccess]::Write, [IO.FileShare]::Read)
                $inputStream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                $total = if ($response.Content.Headers.ContentLength) { $offset + $response.Content.Headers.ContentLength } else { 0 }
                $count = $offset; $buffer = New-Object byte[] 65536; $lastUpdate = [DateTime]::MinValue
                while ($true) {
                    $cancel = [Threading.CancellationTokenSource]::new(); $cancel.CancelAfter(30000)
                    try { $n = $inputStream.ReadAsync($buffer, 0, $buffer.Length, $cancel.Token).GetAwaiter().GetResult() }
                    finally { $cancel.Dispose() }
                    if ($n -eq 0) { break }
                    $output.Write($buffer, 0, $n); $count += $n
                    if (([DateTime]::UtcNow - $lastUpdate).TotalSeconds -ge 1) {
                        $percent = if ($total -gt 0) { [Math]::Min(100, [int](100 * $count / $total)) } else { -1 }
                        Write-Progress -Activity ('下载' + $Label) -Status ('{0:N1} MiB / {1}' -f ($count / 1MB), $(if ($total -gt 0) { '{0:N1} MiB' -f ($total / 1MB) } else { '总大小未知' })) -PercentComplete $percent
                        $lastUpdate = [DateTime]::UtcNow
                    }
                }
                $output.Dispose(); $output = $null
                if ((Get-HaijingFileHash $part) -ne $Sha256) {
                    Remove-Item -LiteralPath $part -Force; Remove-Item -LiteralPath $metaFile -Force
                    throw '下载内容校验不通过，已丢弃这份文件'
                }
                Move-Item -LiteralPath $part -Destination $Destination -Force
                if (Test-Path -LiteralPath $metaFile) { Remove-Item -LiteralPath $metaFile -Force }
                Write-Host ($Label + '：下载完成，SHA256 校验通过。'); return
            } catch {
                $lastReason = if ($_.Exception.Message -match 'HTTP \d+|续传范围|断点不适用|校验不通过') { $_.Exception.Message } else { '连接中断或等待超时' }
                Write-Host ($Label + '：' + $lastReason + '；可用断点会保留。')
            } finally {
                Write-Progress -Activity ('下载' + $Label) -Completed
                if ($output) { $output.Dispose() }; if ($inputStream) { $inputStream.Dispose() }
                if ($response) { $response.Dispose() }; $request.Dispose(); $client.Dispose(); $handler.Dispose()
            }
        }
    }
    throw ($Label + '下载失败（' + $lastReason + '）。检查连接后重新运行，会尝试续传。也可从官方发布页下载同名文件，手动放到：' + $Destination + '，再运行安装。')
}
