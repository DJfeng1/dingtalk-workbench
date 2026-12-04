$ErrorActionPreference = 'Continue'
chcp 65001 > $null

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskName = 'DingTalkWorkbench'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
    $alt = "C:\Users\Administrator\.local\node22\node.exe"
    if (Test-Path $alt) { $node = $alt }
}

Write-Host ""
Write-Host "  钉钉智能工作台 - 开机自启设置" -ForegroundColor Cyan
Write-Host "  ==============================" -ForegroundColor DarkGray
Write-Host ""

if (-not $node) {
    Write-Host "  [错误] 未找到 Node.js" -ForegroundColor Red
    Read-Host "按回车退出"; exit 1
}

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue

if ($existing) {
    Write-Host "  检测到已存在的自启任务，正在移除..." -ForegroundColor Yellow
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "  √ 已移除开机自启" -ForegroundColor Green
    Write-Host ""
    Write-Host "  如需重新启用，再次运行本脚本并选择 Y" -ForegroundColor Gray
    Read-Host "按回车退出"
    exit 0
}

$ans = Read-Host "  是否设置开机自动后台启动？(Y/N)"
if ($ans -notmatch '^[Yy]') {
    Write-Host "  已取消" -ForegroundColor Gray
    Read-Host "按回车退出"
    exit 0
}

$action = New-ScheduledTaskAction -Execute $node `
    -Argument "--no-warnings `"$root\daemon.mjs`"" `
    -WorkingDirectory $root

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName `
    -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description "钉钉智能工作台 - 开机后台启动消息采集" | Out-Null

Write-Host ""
Write-Host "  √ 开机自启已设置" -ForegroundColor Green
Write-Host "    任务名: $taskName" -ForegroundColor Gray
Write-Host "    启动后自动在后台监听钉钉消息" -ForegroundColor Gray
Write-Host ""
Write-Host "  再次运行本脚本可取消自启。" -ForegroundColor DarkGray
Write-Host ""
Read-Host "按回车退出"
