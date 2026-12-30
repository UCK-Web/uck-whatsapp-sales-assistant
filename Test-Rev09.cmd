@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
node local-check.mjs --chat
if errorlevel 1 pause
endlocal
