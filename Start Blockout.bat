@echo off
rem Starts Blockout from its source folder. Double-click to run.
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo Installing Blockout's packages, this happens once...
  call "C:\Program Files\nodejs\npm.cmd" install --no-fund --no-audit
)
start "" "node_modules\electron\dist\electron.exe" .
