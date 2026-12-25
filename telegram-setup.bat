@echo off
cd /d "%~dp0"
if exist "node\node.exe" set "PATH=%CD%\node;%PATH%"
node telegram.mjs --setup
pause
