@echo off
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed or is not on PATH.
  pause
  exit /b 1
)
if not exist node_modules\ws call npm install --omit=dev
start "Maanah support server" /D "%~dp0" cmd /k node server.js
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:8788"

