@echo off
rem One-click fast debug build for Windows. Double-click this file.
rem Builds an unpacked app (no installer, no asar, no compression, no native
rem rebuild) into dist\debug and launches it.
setlocal
cd /d "%~dp0"

if not exist node_modules (
  echo [cue] node_modules missing - installing dependencies once...
  call npm ci || goto :fail
)

rem A running debug copy locks its files and breaks the rebuild.
taskkill /f /im cue.exe >nul 2>&1

echo [cue] Building debug app...
call npx --no-install electron-builder --win dir --x64 ^
  -c.asar=false ^
  -c.compression=store ^
  -c.npmRebuild=false ^
  -c.directories.output=dist/debug || goto :fail

echo [cue] Done: dist\debug\win-unpacked\cue.exe
start "" "dist\debug\win-unpacked\cue.exe"
exit /b 0

:fail
echo.
echo [cue] Debug build FAILED. See output above.
pause
exit /b 1
