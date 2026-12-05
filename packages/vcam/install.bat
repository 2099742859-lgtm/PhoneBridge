@echo off
setlocal
cd /d "%~dp0"

net session >nul 2>&1
if errorlevel 1 (
  echo Requesting administrator rights...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

if not exist "%~dp0PhoneBridgeCamera.dll" (
  echo PhoneBridgeCamera.dll not found next to this script.
  pause
  exit /b 1
)

regsvr32 /s "%~dp0PhoneBridgeCamera.dll"
if errorlevel 1 (
  echo Registration failed. Try running this file as administrator.
  pause
  exit /b 1
)

echo.
echo Installed. Open Zoom / WeChat / Chrome / OBS and pick "PhoneBridge Camera".
echo Keep the PhoneBridge desktop app running so frames keep flowing.
echo.
pause
