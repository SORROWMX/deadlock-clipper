@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"

echo ==================================================
echo   Deadlock TikTok Clipper - 1-Click Installer
echo ==================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" -CreateShortcut
if errorlevel 1 (
    echo.
    echo [ERROR] Installation failed. Check your internet connection and retry.
    pause
    exit /b 1
)

echo.
echo Launching Deadlock TikTok Clipper...
call "%~dp0start.bat" %*
exit /b %ERRORLEVEL%
