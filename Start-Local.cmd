@echo off
node "%~dp0control.mjs" start --refresh
if errorlevel 1 (
  pause
  exit /b 1
)
start "" "http://127.0.0.1:8787/reply#chat"

