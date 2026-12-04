@echo off
chcp 65001 >nul
title 修复登录问题（清理残留状态）
cd /d "%~dp0"

echo.
echo   ============================================
echo      修复登录卡住 / 收不到消息
echo   ============================================
echo.
echo   这个工具会清理：
echo     1. 残留的钉钉采集进程
echo     2. 登录状态缓存（~\.dws\events 下的锁文件）
echo     3. 本地临时缓存
echo.
echo   清理后需要重新登录一次（扫码或授权码）。
echo   你的消息数据不会丢失。
echo.
pause

echo.
echo [1/4] 停止残留进程...
taskkill /F /IM dws.exe /T >nul 2>&1
taskkill /F /IM ollama.exe /T >nul 2>&1
timeout /t 2 /nobreak >nul
echo       完成

echo [2/4] 清理登录锁文件...
if exist "%USERPROFILE%\.dws\events" (
  rd /s /q "%USERPROFILE%\.dws\events" >nul 2>&1
  echo       已清理 events 目录
) else (
  echo       无需清理
)

echo [3/4] 清理临时缓存...
if exist "%LOCALAPPDATA%\dws\schema" (
  rd /s /q "%LOCALAPPDATA%\dws\schema" >nul 2>&1
  echo       已清理 schema 缓存
) else (
  echo       无需清理
)

echo [4/4] 清理应用数据缓存...
if exist "%~dp0data\app-profile" (
  rd /s /q "%~dp0data\app-profile" >nul 2>&1
  echo       已清理窗口缓存
)

echo.
echo   ============================================
echo      清理完成
echo   ============================================
echo.
echo   现在双击桌面图标重新打开工作台，
echo   然后点「立即登录」重新扫码即可。
echo.
pause
