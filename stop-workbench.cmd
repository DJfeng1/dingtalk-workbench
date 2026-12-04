@echo off
REM ===================================================================
REM  停止工作台的服务进程与窗口进程（安装前 / 卸载前调用）
REM
REM  为什么不用 taskkill /IM node.exe：
REM   那会杀掉用户机器上所有 Node 程序（包括用户自己其他的工具）。
REM  这里只精确匹配"本安装目录下的 src\index.mjs 服务进程"和
REM  "使用本程序 app-profile 的浏览器窗口进程"。
REM ===================================================================
setlocal
set "APPDIR=%~dp0"
if "%APPDIR:~-1%"=="\" set "APPDIR=%APPDIR:~0,-1%"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$root='%APPDIR%';" ^
  "$svc = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine -like ('*' + $root + '*src*index.mjs*') };" ^
  "if ($svc) { $svc | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }" ^
  "$win = Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'msedge.exe' -or $_.Name -eq 'chrome.exe') -and $_.CommandLine -and $_.CommandLine -like ('*' + $root + '*app-profile*') };" ^
  "if ($win) { $win | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }" ^
  "Start-Sleep -Milliseconds 800;" ^
  "foreach ($f in @('lockfile','SingletonLock','SingletonCookie','SingletonSocket')) { $p = Join-Path $root ('data\app-profile\' + $f); if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue } }"

exit /b 0
