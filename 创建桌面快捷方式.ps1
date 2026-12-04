$ErrorActionPreference = 'Stop'
chcp 65001 > $null

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

Write-Host ""
Write-Host "  钉钉智能工作台 - 创建桌面快捷方式" -ForegroundColor Cyan
Write-Host "  ==================================" -ForegroundColor DarkGray
Write-Host ""

# 找 node
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
    $alt = "C:\Users\Administrator\.local\node22\node.exe"
    if (Test-Path $alt) { $node = $alt }
}
if (-not $node) {
    Write-Host "  [错误] 未找到 Node.js" -ForegroundColor Red
    Read-Host "按回车退出"
    exit 1
}

$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop '钉钉智能工作台.lnk'

$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnkPath)
$sc.TargetPath = $node
$sc.Arguments = "--no-warnings `"$root\desktop.mjs`""
$sc.WorkingDirectory = $root
$sc.Description = "钉钉智能工作台 - 谁找我了、找我干什么"
$sc.WindowStyle = 7

# 用工作台图标（如果有 ico 就用，没有就用 node 图标）
$ico = Join-Path $root 'assets\icon.ico'
if (Test-Path $ico) { $sc.IconLocation = $ico }
$sc.Save()

Write-Host "  √ 桌面快捷方式已创建：" -ForegroundColor Green
Write-Host "    $lnkPath" -ForegroundColor Gray
Write-Host ""
Write-Host "  双击桌面图标即可打开工作台。" -ForegroundColor Cyan
Write-Host ""
Read-Host "按回车退出"
