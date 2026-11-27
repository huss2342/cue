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

rem Shortcuts: one next to this script, one in the Start menu (so searching
rem "cue" in Start finds the debug build).
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$shell = New-Object -ComObject WScript.Shell;" ^
  "$exe = '%~dp0dist\debug\win-unpacked\cue.exe';" ^
  "$startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'cue (debug).lnk';" ^
  "foreach ($path in @('%~dp0cue (debug).lnk', $startMenu)) {" ^
  "  $s = $shell.CreateShortcut($path);" ^
  "  $s.TargetPath = $exe;" ^
  "  $s.WorkingDirectory = Split-Path $exe;" ^
  "  $s.IconLocation = $exe + ',0';" ^
  "  $s.Description = 'cue debug build';" ^
  "  $s.Save()" ^
  "}" || echo [cue] Warning: could not create the shortcuts.

start "" "dist\debug\win-unpacked\cue.exe"
exit /b 0

:fail
echo.
echo [cue] Debug build FAILED. See output above.
pause
exit /b 1
