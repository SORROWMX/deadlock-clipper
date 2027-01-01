[CmdletBinding()]
param(
    [switch]$Lite,
    [switch]$IncludeNode,
    [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$RootDir = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path $RootDir "dist"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$zipName = if ($Lite) {
    "DeadlockClipper-lite.zip"
} elseif ($IncludeNode) {
    "DeadlockClipper-portable-full-with-node.zip"
} else {
    "DeadlockClipper-portable-full.zip"
}

$zipPath = Join-Path $OutDir $zipName
$stageRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("deadlock-pkg-" + [System.Guid]::NewGuid().ToString("N"))
$pkgDir = Join-Path $stageRoot "DeadlockClipper"

Write-Host "=== Сборка архива: $zipName ===" -ForegroundColor Cyan

try {
    New-Item -ItemType Directory -Force -Path $pkgDir | Out-Null

    # Copy core project files (strictly NO personal data, cache, thumbs, previews, output, dist, or stray *.tmp/*.bak/*.orig)
    foreach ($dirName in @("src", "public", "scripts")) {
        $srcDir = Join-Path $RootDir $dirName
        $dstDir = Join-Path $pkgDir $dirName
        New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
        Get-ChildItem -Path $srcDir -Recurse -File | Where-Object { $_.Extension -notin @(".tmp", ".bak", ".orig") } | ForEach-Object {
            if ($_.Name -in @('publish-release.ps1', 'sign-release.mjs', 'prepare-release.mjs')) { return }
            $rel = $_.FullName.Substring($srcDir.Length).TrimStart('\', '/')
            $targetFile = Join-Path $dstDir $rel
            $targetParent = Split-Path -Parent $targetFile
            if (-not (Test-Path $targetParent)) { New-Item -ItemType Directory -Force -Path $targetParent | Out-Null }
            Copy-Item -Path $_.FullName -Destination $targetFile -Force
        }
    }

    $testDir = Join-Path $RootDir "test"
    if (Test-Path -LiteralPath $testDir) {
        New-Item -ItemType Directory -Force -Path (Join-Path $pkgDir "test") | Out-Null
        Get-ChildItem -LiteralPath $testDir -File -Filter '*.test.js' | Copy-Item -Destination (Join-Path $pkgDir "test")
    }

    foreach ($f in @("package.json", "launcher.mjs", "start.bat", "install.bat", "README.md")) {
        $srcF = Join-Path $RootDir $f
        if (Test-Path $srcF) {
            Copy-Item -Path $srcF -Destination (Join-Path $pkgDir $f) -Force
        }
    }

    # Clean empty data skeleton (NO accounts.json, NO cache/thumbs/previews)
    $pkgData = Join-Path $pkgDir "data"
    New-Item -ItemType Directory -Force -Path $pkgData, (Join-Path $pkgData "cache"), (Join-Path $pkgData "thumbs"), (Join-Path $pkgData "previews") | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $pkgData "accounts.json"), "[]`n", [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::WriteAllText((Join-Path $pkgData "settings.json"), "{`n  `"segmentCacheMaxMb`": 1536,`n  `"totalCacheMaxMb`": 3072`n}`n", [System.Text.UTF8Encoding]::new($false))

    # Binaries
    $pkgBin = Join-Path $pkgDir "bin"
    New-Item -ItemType Directory -Force -Path $pkgBin | Out-Null

    if (-not $Lite) {
        foreach ($exe in @("ffmpeg.exe", "ffprobe.exe", "yt-dlp.exe")) {
            $srcExe = Join-Path $RootDir (Join-Path "bin" $exe)
            if (Test-Path $srcExe) {
                Copy-Item -Path $srcExe -Destination (Join-Path $pkgBin $exe) -Force
                Write-Host "  + bin\$exe"
            } elseif ($exe -ne "yt-dlp.exe") {
                throw "Не найден обязательный файл $srcExe (используйте -Lite или запустите scripts\setup-ffmpeg.ps1)."
            }
        }

        if ($IncludeNode) {
            $portableNode = Join-Path $RootDir "bin\node\node.exe"
            if (-not (Test-Path $portableNode)) {
                Write-Host "  [INFO] Скачиваю портативный node.exe для полного архива..." -ForegroundColor Yellow
                $tmpNodeRoot = Join-Path $stageRoot "node-dl"
                . (Join-Path $PSScriptRoot 'downloads.ps1')
                New-Item -ItemType Directory -Force -Path $tmpNodeRoot | Out-Null
                $nodeUrl = "https://nodejs.org/dist/$nodeVer/node-$nodeVer-win-x64.zip"
                $nodeZip = Join-Path $tmpNodeRoot "node.zip"
                $curlExe = Get-Command "curl.exe" -ErrorAction SilentlyContinue
                if ($curlExe) {
                    & $curlExe.Source -fL --retry 3 --retry-delay 2 -o $nodeZip $nodeUrl
                    if ($LASTEXITCODE -ne 0) { throw "curl.exe exited with code $LASTEXITCODE" }
                } else {
                    Invoke-WebRequest -Uri $nodeUrl -OutFile $nodeZip -UseBasicParsing
                }
                Assert-DownloadHash $nodeZip $nodeSha256
                Expand-Archive -Path $nodeZip -DestinationPath (Join-Path $tmpNodeRoot "ext") -Force
                $foundNode = Get-ChildItem -Path (Join-Path $tmpNodeRoot "ext") -Recurse -Filter "node.exe" | Select-Object -First 1
                if (-not $foundNode) { throw "node.exe не найден в архиве Node.js" }
                $portableNode = $foundNode.FullName
            }
            New-Item -ItemType Directory -Force -Path (Join-Path $pkgBin "node") | Out-Null
            Copy-Item -Path $portableNode -Destination (Join-Path $pkgBin "node\node.exe") -Force
            Write-Host "  + bin\node\node.exe"
        }
    } else {
        Write-Host "  (Lite-режим: install.bat автоматически скачает Node.js, FFmpeg и yt-dlp при первом запуске)"
    }

    if (Test-Path $zipPath) { Remove-Item -Force $zipPath }
    Write-Host "Упаковка ZIP..."
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.CompressionLevel]$level = if ($Lite) {
        [System.IO.Compression.CompressionLevel]::Optimal
    } else {
        [System.IO.Compression.CompressionLevel]::Fastest
    }
    [System.IO.Compression.ZipFile]::CreateFromDirectory($pkgDir, $zipPath, $level, $false)

    $mb = [Math]::Round((Get-Item $zipPath).Length / 1MB, 2)
    Write-Host "[OK] Готово: $zipPath ($mb MB)" -ForegroundColor Green
} finally {
    if (Test-Path $stageRoot) {
        Remove-Item -Path $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
