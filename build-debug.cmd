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

rem Shortcut next to this script so the debug app is one click to reopen.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$s = (New-Object -ComObject WScript.Shell).CreateShortcut('%~dp0cue (debug).lnk');" ^
  "$s.TargetPath = '%~dp0dist\debug\win-unpacked\cue.exe';" ^
  "$s.WorkingDirectory = '%~dp0dist\debug\win-unpacked';" ^
  "$s.IconLocation = '%~dp0dist\debug\win-unpacked\cue.exe,0';" ^
  "$s.Save()" || echo [cue] Warning: could not create the shortcut.

start "" "dist\debug\win-unpacked\cue.exe"
exit /b 0

:fail
echo.
echo [cue] Debug build FAILED. See output above.
pause
exit /b 1
