@echo off
chcp 65001 >nul
title 钉钉登录（设备流）
cd /d "%~dp0"

echo.
echo   ============================================
echo      钉钉登录
echo   ============================================
echo.
echo   即将显示一个授权码，请在手机钉钉里确认。
echo   全程不需要浏览器、不需要网络端口。
echo.

if not exist "runtime\dws.exe" (
  echo   [错误] 未找到 runtime\dws.exe
  pause
  exit /b 1
)

runtime\dws.exe auth login --device

echo.
echo   ============================================
echo   完成。可以关闭本窗口，回到工作台。
echo   ============================================
echo.
pause
