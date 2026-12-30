@echo off
node "%~dp0control.mjs" stop
if errorlevel 1 (
  pause
  exit /b 1
)

