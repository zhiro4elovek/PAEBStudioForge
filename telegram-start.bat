@echo off
cd /d "%~dp0"
if exist "node\node.exe" set "PATH=%CD%\node;%PATH%"
node telegram.mjs --start
if errorlevel 1 (pause) else (timeout /t 3 >nul)
