@echo off
setlocal
title InkLink Lite
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [ERROR] Node.js not found. Install Node.js 18 or newer:
  echo         https://nodejs.org/
  echo.
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 18 (
  echo.
  echo [ERROR] Node.js 18+ is required. Current: 
  node -v
  echo.
  pause
  exit /b 1
)

node -e "require('ws');require('koffi');require('jpeg-js')" >nul 2>nul
if errorlevel 1 (
  echo [setup] Installing ws + koffi + jpeg-js...
  call npm.cmd install --no-audit --no-fund --ignore-scripts --cache "%CD%\.npm-cache"
  if errorlevel 1 (
    echo.
    echo [ERROR] npm install failed. Check network/proxy, then run:
    echo         npm.cmd install
    echo.
    pause
    exit /b 1
  )
  if exist "%CD%\.npm-cache" rmdir /s /q "%CD%\.npm-cache" >nul 2>nul
)

node server.js %*
if errorlevel 1 (
  echo.
  echo [ERROR] Server exited.
  pause
)
endlocal
