@echo off
cd /d "%~dp0"
echo Stopping Lantern Arena...
node game-manager.js stop
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
timeout /t 2 /nobreak >nul
exit /b 0
