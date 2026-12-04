@echo off
chcp 65001 >nul
title 钉钉智能工作台
cd /d "%~dp0"

set "NODE_EXE=node"
where node >nul 2>nul
if errorlevel 1 (
  if exist "C:\Users\Administrator\.local\node22\node.exe" (
    set "NODE_EXE=C:\Users\Administrator\.local\node22\node.exe"
  ) else (
    echo [错误] 未找到 Node.js，请先安装 Node 22+
    pause
    exit /b 1
  )
)

echo.
echo   正在打开钉钉智能工作台...
echo.

"%NODE_EXE%" --no-warnings desktop.mjs
