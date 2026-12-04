@echo off
chcp 65001 >nul
title 钉钉智能工作台（离线版）
cd /d "%~dp0"

REM 优先使用内置的 Node，避免同事电脑没装
set "NODE_EXE=%~dp0runtime\node.exe"
if not exist "%NODE_EXE%" (
  set "NODE_EXE=node"
  where node >nul 2>nul
  if errorlevel 1 (
    echo [错误] 未找到 Node.js 运行环境
    pause
    exit /b 1
  )
)

echo.
echo   ============================================
echo      钉钉智能工作台 · 离线版
echo   ============================================
echo.

echo [1/3] 启动本地 AI 引擎（不需要联网）...
if exist "%~dp0runtime\ollama.exe" (
  set "OLLAMA_MODELS=%~dp0runtime\models"
  set "OLLAMA_HOST=127.0.0.1:11434"
  start "" /B "%~dp0runtime\ollama.exe" serve >nul 2>&1
  timeout /t 5 /nobreak >nul
  echo       本地 AI 已就绪
) else (
  echo       [提示] 未找到内置 AI，将使用规则分析
)

echo [2/3] 请确保钉钉客户端已登录...

echo [3/3] 启动工作台...
echo.
echo   请打开浏览器访问: http://127.0.0.1:17653
echo.

"%NODE_EXE%" --no-warnings src\index.mjs
pause
