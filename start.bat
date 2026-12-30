@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"

set "NO_BROWSER=0"
:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--no-browser" set "NO_BROWSER=1"
shift
goto :parse_args
:args_done

if "%PORT%"=="" set "PORT=3847"
set "SHARED_BIN=%LOCALAPPDATA%\DeadlockClipper\bin"

call :find_tools
set "NEED_INSTALL=0"
if not defined NODE_EXE set "NEED_INSTALL=1"
if not defined FFMPEG_OK set "NEED_INSTALL=1"
if not defined FFPROBE_OK set "NEED_INSTALL=1"

if "%NEED_INSTALL%"=="1" (
    echo [INFO] First launch - installing shared components ^(Node.js / FFmpeg / yt-dlp^) once globally...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1"
    if errorlevel 1 (
        echo [ERROR] Failed to install required components.
        pause
        exit /b 1
    )
    call :find_tools
)

if not defined NODE_EXE (
    echo [ERROR] Node.js not found. Please run install.bat.
    pause
    exit /b 1
)

if not defined FFMPEG_OK (
    echo [ERROR] ffmpeg.exe not found. Please run install.bat.
    pause
    exit /b 1
)

if not defined FFPROBE_OK (
    echo [ERROR] ffprobe.exe not found. Please run install.bat.
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = 0; $raw = [string]$env:PORT; if (-not [int]::TryParse($raw.Trim(), [ref]$p) -or $p -lt 1 -or $p -gt 65535) { [Console]::Error.WriteLine('Invalid PORT: ' + $raw); exit 1 }; $conns = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue; $stopped = $false; if ($conns) { foreach ($procId in ($conns.OwningProcess | Select-Object -Unique)) { $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue; if ($proc -and $proc.ProcessName -eq 'node') { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue; Write-Host ('Stopped previous server PID ' + $procId + ' on port ' + $p); $stopped = $true } } }; if ($stopped) { Start-Sleep -Milliseconds 300 }"
if errorlevel 1 (
    echo [ERROR] Invalid PORT: %PORT%
    pause
    exit /b 1
)

echo Starting Deadlock TikTok Clipper on http://localhost:%PORT% ...
echo Node: %NODE_EXE%
if "%NO_BROWSER%"=="0" start "" /b cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:%PORT%"

"%NODE_EXE%" "%~dp0src\server.js"
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] Server exited with code %EXIT_CODE%.
    pause
)

exit /b %EXIT_CODE%

:find_tools
set "NODE_EXE="
if exist "%~dp0bin\node\node.exe" set "NODE_EXE=%~dp0bin\node\node.exe"
if not defined NODE_EXE if exist "%SHARED_BIN%\node\node.exe" set "NODE_EXE=%SHARED_BIN%\node\node.exe"
if not defined NODE_EXE (
    for /f "delims=" %%N in ('where node 2^>nul') do (
        if not defined NODE_EXE set "NODE_EXE=%%N"
    )
)

set "FFMPEG_OK="
if exist "%~dp0bin\ffmpeg.exe" set "FFMPEG_OK=1"
if not defined FFMPEG_OK if exist "%SHARED_BIN%\ffmpeg.exe" set "FFMPEG_OK=1"
if not defined FFMPEG_OK (
    for /f "delims=" %%F in ('where ffmpeg 2^>nul') do (
        echo %%F | findstr /i "ShareX" >nul
        if errorlevel 1 if not defined FFMPEG_OK set "FFMPEG_OK=1"
    )
)

set "FFPROBE_OK="
if exist "%~dp0bin\ffprobe.exe" set "FFPROBE_OK=1"
if not defined FFPROBE_OK if exist "%SHARED_BIN%\ffprobe.exe" set "FFPROBE_OK=1"
if not defined FFPROBE_OK (
    for /f "delims=" %%P in ('where ffprobe 2^>nul') do (
        echo %%P | findstr /i "ShareX" >nul
        if errorlevel 1 if not defined FFPROBE_OK set "FFPROBE_OK=1"
    )
)
exit /b 0
