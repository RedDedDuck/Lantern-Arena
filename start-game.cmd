@echo off
cd /d "%~dp0"
echo Starting Lantern Arena...
node game-manager.js start
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
start "" "http://127.0.0.1:3000"
exit /b 0
