[CmdletBinding()]
param(
    [string]$BinDir = "",
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if ([string]::IsNullOrWhiteSpace($BinDir)) {
    $BinDir = Join-Path (Split-Path -Parent $PSScriptRoot) "bin"
}
$BinDir = [System.IO.Path]::GetFullPath($BinDir)
$ffmpegTarget = Join-Path $BinDir "ffmpeg.exe"
$ffprobeTarget = Join-Path $BinDir "ffprobe.exe"
$ytdlpTarget = Join-Path $BinDir "yt-dlp.exe"

if (-not $Force -and (Test-Path $ffmpegTarget) -and (Test-Path $ffprobeTarget) -and (Test-Path $ytdlpTarget)) {
    Write-Host "FFmpeg, FFprobe, and yt-dlp are already installed in $BinDir"
    & $ffmpegTarget -version | Select-Object -First 1
    & $ffprobeTarget -version | Select-Object -First 1
    Write-Host ("yt-dlp version " + (& $ytdlpTarget --version))
    Write-Host "Use -Force to re-download."
    exit 0
}

. (Join-Path $PSScriptRoot 'downloads.ps1')

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

$needFfmpeg = $Force -or -not (Test-Path $ffmpegTarget) -or -not (Test-Path $ffprobeTarget)
$needYtdlp = $Force -or -not (Test-Path $ytdlpTarget)
$curlExe = Get-Command "curl.exe" -ErrorAction SilentlyContinue

if ($needFfmpeg) {
    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("deadlock-ffmpeg-" + [System.Guid]::NewGuid().ToString("N"))
    $zipPath = Join-Path $tempRoot "ffmpeg.zip"
    $extractDir = Join-Path $tempRoot "extract"

    New-Item -ItemType Directory -Force -Path $extractDir | Out-Null

    try {
        $downloadedFrom = $null

        foreach ($url in $ffmpegUrls) {
            Write-Host "Downloading standalone Windows x64 FFmpeg from:"
            Write-Host "  $url"
            try {
                if (Test-Path $zipPath) { Remove-Item -Force $zipPath }
                if ($curlExe) {
                    & $curlExe.Source -fL --retry 3 --retry-delay 2 -o $zipPath $url
                    if ($LASTEXITCODE -ne 0) {
                        throw "curl.exe exited with code $LASTEXITCODE"
                    }
                } else {
                    Invoke-WebRequest -Uri $url -OutFile $zipPath -UseBasicParsing
                }

                if ((Test-Path $zipPath) -and ((Get-Item $zipPath).Length -gt 10MB)) {
                    Assert-DownloadHash $zipPath $ffmpegSha256
                    $downloadedFrom = $url
                    break
                } else {
                    throw "Downloaded file missing or unexpectedly small."
                }
            } catch {
                Write-Warning "Failed from $url : $($_.Exception.Message)"
            }
        }

        if (-not $downloadedFrom) {
            throw "Could not download FFmpeg from any configured mirror."
        }

        $zipSizeMB = [Math]::Round((Get-Item $zipPath).Length / 1MB, 2)
        Write-Host "Downloaded $zipSizeMB MB from $downloadedFrom"
        Write-Host "Extracting archive..."

        Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

        $foundFfmpeg = Get-ChildItem -Path $extractDir -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
        $foundFfprobe = Get-ChildItem -Path $extractDir -Recurse -Filter "ffprobe.exe" | Select-Object -First 1

        if (-not $foundFfmpeg -or -not $foundFfprobe) {
            throw "Archive did not contain both ffmpeg.exe and ffprobe.exe."
        }

        Copy-Item -Path $foundFfmpeg.FullName -Destination $ffmpegTarget -Force
        Copy-Item -Path $foundFfprobe.FullName -Destination $ffprobeTarget -Force

        $ffmpegMB = [Math]::Round((Get-Item $ffmpegTarget).Length / 1MB, 2)
        $ffprobeMB = [Math]::Round((Get-Item $ffprobeTarget).Length / 1MB, 2)

        Write-Host "Installed:"
        Write-Host "  $ffmpegTarget ($ffmpegMB MB)"
        Write-Host "  $ffprobeTarget ($ffprobeMB MB)"
        Write-Host "Source URL: $downloadedFrom"
        & $ffmpegTarget -version | Select-Object -First 1
        & $ffprobeTarget -version | Select-Object -First 1
    }
    finally {
        if (Test-Path $tempRoot) {
            Write-Host "Cleaning up temporary files..."
            Remove-Item -Path $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

if ($needYtdlp) {
    Write-Host "Downloading optional standalone yt-dlp from:"
    Write-Host "  $ytdlpUrl"
    $stagedExe = Join-Path $BinDir ("yt-dlp-" + [Guid]::NewGuid().ToString("N") + ".tmp")
    try {
        if ($curlExe) {
            & $curlExe.Source -fL --retry 3 --retry-delay 2 -o $stagedExe $ytdlpUrl
            if ($LASTEXITCODE -ne 0) {
                throw "curl.exe exited with code $LASTEXITCODE"
            }
        } else {
            Invoke-WebRequest -Uri $ytdlpUrl -OutFile $stagedExe -UseBasicParsing
        }
        Assert-DownloadHash $stagedExe $ytdlpSha256
        Move-Item -LiteralPath $stagedExe -Destination $ytdlpTarget -Force
        $ytdlpMB = [Math]::Round((Get-Item $ytdlpTarget).Length / 1MB, 2)
        Write-Host "Installed: $ytdlpTarget ($ytdlpMB MB)"
        Write-Host ("yt-dlp version " + (& $ytdlpTarget --version))
    } catch {
        Write-Warning "Optional yt-dlp download failed: $($_.Exception.Message)"
    } finally {
        Remove-Item -LiteralPath $stagedExe -Force -ErrorAction SilentlyContinue
    }
}
