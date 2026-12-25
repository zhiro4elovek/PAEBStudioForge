@echo off
setlocal
cd /d "%~dp0"
if exist "node\node.exe" set "PATH=%CD%\node;%PATH%"
node login.mjs %*
if errorlevel 1 pause
