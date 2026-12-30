[CmdletBinding()]
param(
    [switch]$CreateShortcut,
    [switch]$SkipFfmpeg,
    [switch]$SkipNode,
    [switch]$ForceNode,
    [switch]$LocalBin
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RootDir = Split-Path -Parent $PSScriptRoot
$LocalBinDir = Join-Path $RootDir "bin"
$SharedBinDir = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "DeadlockClipper\bin" } else { $LocalBinDir }
$TargetBinDir = if ($LocalBin) { $LocalBinDir } else { $SharedBinDir }

$TargetNodeDir = Join-Path $TargetBinDir "node"
$TargetNodeExe = Join-Path $TargetNodeDir "node.exe"
$LocalNodeExe = Join-Path $LocalBinDir "node\node.exe"
$DataDir = Join-Path $RootDir "data"

Write-Host "=== Deadlock TikTok Clipper: Установка ===" -ForegroundColor Cyan
Write-Host "Папка проекта:    $RootDir"
Write-Host "Общая папка bin:  $TargetBinDir"

New-Item -ItemType Directory -Force -Path $TargetBinDir, $DataDir, (Join-Path $DataDir "cache"), (Join-Path $DataDir "thumbs"), (Join-Path $DataDir "previews") | Out-Null

function Add-ToUserPath {
    param([string]$DirToAdd)
    if ([string]::IsNullOrWhiteSpace($DirToAdd) -or -not (Test-Path $DirToAdd)) { return }
    try {
        $normalized = [System.IO.Path]::GetFullPath($DirToAdd).TrimEnd('\')
        $current = [Environment]::GetEnvironmentVariable("Path", "User")
        if ($null -eq $current) { $current = "" }
        $parts = @($current -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        $exists = $false
        foreach ($p in $parts) {
            if ($p.TrimEnd('\') -ieq $normalized) { $exists = $true; break }
        }
        if (-not $exists) {
            $newPath = ($parts + $normalized) -join ';'
            [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
            Write-Host "[OK] Добавлено в PATH пользователя: $normalized" -ForegroundColor Green
        }
        # Also make available in current process
        $procParts = @($env:Path -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        $inProc = $false
        foreach ($p in $procParts) {
            if ($p.TrimEnd('\') -ieq $normalized) { $inProc = $true; break }
        }
        if (-not $inProc) {
            $env:Path = "$normalized;$env:Path"
        }
    } catch {
        Write-Warning "Не удалось обновить PATH пользователя: $($_.Exception.Message)"
    }
}

function Get-NodeMajorVersion {
    param([string]$NodeExe)
    try {
        $ver = (& $NodeExe --version 2>$null | Select-Object -First 1)
        if ($ver -match '^v(\d+)\.') {
            return [int]$Matches[1]
        }
    } catch { }
    return 0
}

function Find-GlobalTool {
    param([string]$ExeName)
    $cmds = Get-Command $ExeName -All -ErrorAction SilentlyContinue
    if ($cmds) {
        foreach ($c in $cmds) {
            if ($c.Source -and $c.Source -notmatch 'ShareX' -and (Test-Path $c.Source)) {
                return $c.Source
            }
        }
    }
    return $null
}

# 1. Node.js (shared in %LOCALAPPDATA%\DeadlockClipper\bin\node\ + added to User PATH)
if (-not $SkipNode) {
    $nodeReady = $false
    $nodePathForEnv = $null

    if (-not $ForceNode) {
        # Check system PATH first
        $sysNode = Get-Command "node.exe" -ErrorAction SilentlyContinue
        if (-not $sysNode) { $sysNode = Get-Command "node" -ErrorAction SilentlyContinue }
        if ($sysNode -and (Get-NodeMajorVersion $sysNode.Source) -ge 18) {
            Write-Host "[OK] Глобальный Node.js найден: $($sysNode.Source)" -ForegroundColor Green
            $nodeReady = $true
        }

        # Check shared global bin\node\
        if (-not $nodeReady -and (Test-Path $TargetNodeExe) -and (Get-NodeMajorVersion $TargetNodeExe) -ge 18) {
            Write-Host "[OK] Общий Node.js найден: $TargetNodeExe" -ForegroundColor Green
            $nodeReady = $true
            $nodePathForEnv = $TargetNodeDir
        }

        # Migrate previously downloaded local bin\node\node.exe into shared folder so it's never re-downloaded
        if (-not $nodeReady -and -not $LocalBin -and (Test-Path $LocalNodeExe) -and (Get-NodeMajorVersion $LocalNodeExe) -ge 18) {
            New-Item -ItemType Directory -Force -Path $TargetNodeDir | Out-Null
            Copy-Item -Path $LocalNodeExe -Destination $TargetNodeExe -Force
            Write-Host "[OK] Скопирован локальный Node.js в общую папку: $TargetNodeExe" -ForegroundColor Green
            $nodeReady = $true
            $nodePathForEnv = $TargetNodeDir
        }
    }

    if (-not $nodeReady) {
        Write-Host "[INFO] Node.js 18+ не найден. Скачиваю один раз глобально для пользователя..." -ForegroundColor Yellow
        $curlExe = Get-Command "curl.exe" -ErrorAction SilentlyContinue
        $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("deadlock-node-" + [System.Guid]::NewGuid().ToString("N"))
        $zipPath = Join-Path $tempRoot "node.zip"
        $extractDir = Join-Path $tempRoot "extract"
        New-Item -ItemType Directory -Force -Path $extractDir | Out-Null

        try {
            $nodeVer = "v22.14.0"
            try {
                $index = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -TimeoutSec 20
                $lts = $index | Where-Object { $_.lts -ne $false -and $_.version -match '^v22\.' } | Select-Object -First 1
                if (-not $lts) { $lts = $index | Where-Object { $_.lts -ne $false } | Select-Object -First 1 }
                if ($lts -and $lts.version) { $nodeVer = [string]$lts.version }
            } catch {
                Write-Warning "Не удалось получить список версий nodejs.org, использую $nodeVer"
            }

            $nodeUrl = "https://nodejs.org/dist/$nodeVer/node-$nodeVer-win-x64.zip"
            Write-Host "  $nodeUrl"

            if ($curlExe) {
                & $curlExe.Source -fL --retry 3 --retry-delay 2 -o $zipPath $nodeUrl
                if ($LASTEXITCODE -ne 0) { throw "curl.exe exited with code $LASTEXITCODE" }
            } else {
                Invoke-WebRequest -Uri $nodeUrl -OutFile $zipPath -UseBasicParsing
            }

            if (-not (Test-Path $zipPath) -or (Get-Item $zipPath).Length -lt 10MB) {
                throw "Скачанный архив Node.js отсутствует или повреждён."
            }

            Write-Host "Распаковка Node.js $nodeVer..."
            Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
            $foundNodeExe = Get-ChildItem -Path $extractDir -Recurse -Filter "node.exe" | Select-Object -First 1
            if (-not $foundNodeExe) {
                throw "В архиве Node.js не найден node.exe."
            }

            New-Item -ItemType Directory -Force -Path $TargetNodeDir | Out-Null
            Copy-Item -Path $foundNodeExe.FullName -Destination $TargetNodeExe -Force
            $mb = [Math]::Round((Get-Item $TargetNodeExe).Length / 1MB, 1)
            Write-Host ("[OK] Установлен Node.js " + (& $TargetNodeExe --version) + " ($mb MB) -> $TargetNodeExe") -ForegroundColor Green
            $nodePathForEnv = $TargetNodeDir
        } finally {
            if (Test-Path $tempRoot) {
                Remove-Item -Path $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    if ($nodePathForEnv -and -not $LocalBin) {
        Add-ToUserPath $nodePathForEnv
    }
}

# 2. FFmpeg, FFprobe & yt-dlp (shared in %LOCALAPPDATA%\DeadlockClipper\bin\ + added to User PATH)
if (-not $SkipFfmpeg) {
    $addedBinPath = $false

    # Migrate any existing local binaries into shared folder so they are never re-downloaded
    if (-not $LocalBin) {
        foreach ($exe in @("ffmpeg.exe", "ffprobe.exe", "yt-dlp.exe")) {
            $localF = Join-Path $LocalBinDir $exe
            $sharedF = Join-Path $TargetBinDir $exe
            if ((Test-Path $localF) -and -not (Test-Path $sharedF)) {
                Copy-Item -Path $localF -Destination $sharedF -Force
                Write-Host "[OK] Скопирован локальный $exe в общую папку: $sharedF" -ForegroundColor Green
            }
        }
    }

    $haveFfmpeg = (Test-Path (Join-Path $TargetBinDir "ffmpeg.exe")) -or (Test-Path (Join-Path $LocalBinDir "ffmpeg.exe")) -or ($null -ne (Find-GlobalTool "ffmpeg.exe"))
    $haveFfprobe = (Test-Path (Join-Path $TargetBinDir "ffprobe.exe")) -or (Test-Path (Join-Path $LocalBinDir "ffprobe.exe")) -or ($null -ne (Find-GlobalTool "ffprobe.exe"))
    $haveYtdlp = (Test-Path (Join-Path $TargetBinDir "yt-dlp.exe")) -or (Test-Path (Join-Path $LocalBinDir "yt-dlp.exe")) -or ($null -ne (Find-GlobalTool "yt-dlp.exe"))

    if ($haveFfmpeg -and $haveFfprobe -and $haveYtdlp) {
        Write-Host "[OK] FFmpeg, FFprobe и yt-dlp уже установлены глобально / в проекте." -ForegroundColor Green
    } else {
        Write-Host "[INFO] Устанавливаю FFmpeg, FFprobe и yt-dlp в общую папку $TargetBinDir ..." -ForegroundColor Yellow
        & (Join-Path $PSScriptRoot "setup-ffmpeg.ps1") -BinDir $TargetBinDir
        if (-not (Test-Path (Join-Path $TargetBinDir "ffmpeg.exe")) -or -not (Test-Path (Join-Path $TargetBinDir "ffprobe.exe"))) {
            throw "После установки отсутствуют ffmpeg.exe или ffprobe.exe в $TargetBinDir."
        }
        Write-Host "[OK] FFmpeg и yt-dlp установлены глобально." -ForegroundColor Green
    }

    if (-not $LocalBin -and (Test-Path (Join-Path $TargetBinDir "ffmpeg.exe"))) {
        Add-ToUserPath $TargetBinDir
    }
}

# 3. Clean data skeleton (never overwrites existing user data)
$accountsFile = Join-Path $DataDir "accounts.json"
if (-not (Test-Path $accountsFile)) {
    [System.IO.File]::WriteAllText($accountsFile, "[]`n", [System.Text.UTF8Encoding]::new($false))
    Write-Host "[OK] Создан чистый data\accounts.json"
}

$settingsFile = Join-Path $DataDir "settings.json"
if (-not (Test-Path $settingsFile)) {
    $defaultSettings = "{`n  `"deadlockApiKey`": `"`",`n  `"segmentCacheMaxMb`": 1536`n}`n"
    [System.IO.File]::WriteAllText($settingsFile, $defaultSettings, [System.Text.UTF8Encoding]::new($false))
    Write-Host "[OK] Создан чистый data\settings.json"
}

# 4. Verify bundled heroes fallback
$heroesDefault = Join-Path $RootDir "src\heroes-default.json"
if (Test-Path $heroesDefault) {
    Write-Host "[OK] Оффлайн-словарь героев на месте: src\heroes-default.json" -ForegroundColor Green
}

# 5. Optional Desktop shortcut
if ($CreateShortcut) {
    try {
        $desktop = [Environment]::GetFolderPath("Desktop")
        if ($desktop -and (Test-Path $desktop)) {
            $lnkPath = Join-Path $desktop "Deadlock Clipper.lnk"
            $wsh = New-Object -ComObject WScript.Shell
            $sc = $wsh.CreateShortcut($lnkPath)
            $sc.TargetPath = Join-Path $RootDir "start.bat"
            $sc.WorkingDirectory = $RootDir
            $sc.Description = "Deadlock TikTok Auto-Clipper"
            $sc.IconLocation = "shell32.dll,115"
            $sc.Save()
            Write-Host "[OK] Создан ярлык на рабочем столе: $lnkPath" -ForegroundColor Green
        }
    } catch {
        Write-Warning "Не удалось создать ярлык на рабочем столе: $($_.Exception.Message)"
    }
}

Write-Host ""
Write-Host "=== Установка завершена! Общие утилиты больше не будут перекачиваться при обновлениях. ===" -ForegroundColor Cyan
