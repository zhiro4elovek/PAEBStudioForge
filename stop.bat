@echo off
cd /d "%~dp0"
if exist "node\node.exe" set "PATH=%CD%\node;%PATH%"
node launch.mjs --stop
if errorlevel 1 pause
