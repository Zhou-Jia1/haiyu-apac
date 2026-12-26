@echo off
setlocal
powershell.exe -NoProfile -NonInteractive -File "%~dp0stop-dashboard.ps1" -Port 3188
if errorlevel 1 (
  echo Stop the demo with Ctrl+C in its original window.
  pause
  exit /b 1
)
