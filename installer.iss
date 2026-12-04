; ============================================================
;  钉钉智能工作台 · 安装程序脚本 (Inno Setup 7)
;  生成标准 Windows 安装包 EXE
; ============================================================

#define AppName "钉钉智能工作台"
#define AppVersion "1.0.13"
#define AppPublisher "内部工具"
#define AppId "{{8F3A2C1D-7B4E-4A9C-B2D5-6E1F8A3C5D7B}"

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={autopf}\DingTalkWorkbench
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
OutputDir=dist
OutputBaseFilename=钉钉智能工作台-安装程序
; 模型权重是高熵数据（已压缩过），再压缩几乎无效且极慢
; lzma2/fast + 模型 nocompression：构建时间从 30+ 分钟降到 20 秒
Compression=lzma2/fast
SolidCompression=no
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; 不需要管理员权限，装到用户目录即可（同事可能没有管理员账号）
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
SetupIconFile=assets\icon.ico
UninstallDisplayIcon={app}\assets\icon.ico
UninstallDisplayName={#AppName}
AllowCancelDuringInstall=yes
; 安装界面显示中文
ShowLanguageDialog=no

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务:"; Flags: checkedonce

[Files]
; --- 程序主体 ---
Source: "src\*"; DestDir: "{app}\src"; Flags: recursesubdirs createallsubdirs
Source: "public\*"; DestDir: "{app}\public"; Flags: recursesubdirs createallsubdirs
Source: "assets\*"; DestDir: "{app}\assets"; Flags: recursesubdirs createallsubdirs
Source: "launcher.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "setup.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "desktop.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "daemon.mjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "package.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "使用说明.txt"; DestDir: "{app}"; Flags: ignoreversion isreadme
Source: "登录钉钉.bat"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist
Source: "修复登录问题.bat"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist

; --- 运行时（Node + dws）---
Source: "runtime\node.exe"; DestDir: "{app}\runtime"; Flags: ignoreversion
Source: "runtime\dws.exe"; DestDir: "{app}\runtime"; Flags: ignoreversion
Source: "runtime\skt.bin"; DestDir: "{app}\runtime"; Flags: ignoreversion skipifsourcedoesntexist
Source: "runtime\x7k2m9p4q1w864.dll"; DestDir: "{app}\runtime"; Flags: ignoreversion skipifsourcedoesntexist
Source: "runtime\.dws-runtime-manifest.json"; DestDir: "{app}\runtime"; Flags: ignoreversion skipifsourcedoesntexist


; --- 默认配置（只在不存在时写入，保留用户设置）---
Source: "config.json"; DestDir: "{app}"; Flags: onlyifdoesntexist uninsneveruninstall

[Dirs]
Name: "{app}\data"; Permissions: users-modify
Name: "{app}\data\logs"; Permissions: users-modify

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\runtime\node.exe"; Parameters: """{app}\launcher.mjs"""; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"
Name: "{group}\登录钉钉"; Filename: "{app}\登录钉钉.bat"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"
Name: "{group}\修复登录问题"; Filename: "{app}\修复登录问题.bat"; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"
Name: "{group}\卸载 {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\runtime\node.exe"; Parameters: """{app}\launcher.mjs"""; WorkingDir: "{app}"; IconFilename: "{app}\assets\icon.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\runtime\node.exe"; Parameters: """{app}\launcher.mjs"""; WorkingDir: "{app}"; Description: "立即启动 {#AppName}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; 只结束本程序自己的服务进程与窗口进程，绝不能用 taskkill /IM node.exe 误杀用户机器上其他 Node 程序
Filename: "{app}\stop-workbench.cmd"; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "StopWorkbench"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\data\app-profile"

[Code]
var
  KeepData: Boolean;

// 升级检测
// 注意：静默安装（/SILENT 或 /VERYSILENT）时必须直接放行，
// 否则 MsgBox 在无界面模式下返回默认值会导致安装被中止
function InitializeSetup(): Boolean;
var
  OldVersion: String;
begin
  Result := True;

  // 静默安装不弹窗，直接覆盖升级
  if WizardSilent() then
    Exit;

  if RegQueryStringValue(HKCU,
    'Software\Microsoft\Windows\CurrentVersion\Uninstall\{8F3A2C1D-7B4E-4A9C-B2D5-6E1F8A3C5D7B}_is1',
    'DisplayVersion', OldVersion) then
  begin
    if MsgBox('检测到已安装版本 ' + OldVersion + '，是否覆盖升级？',
      mbConfirmation, MB_YESNO) = IDNO then
      Result := False;
  end;
end;

// 安装前：停掉正在运行的旧服务与旧窗口，避免文件占用 / 端口占用 / profile 锁残留
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  StopScript: String;
  ExecResult: Integer;
begin
  Result := '';
  StopScript := ExpandConstant('{app}\stop-workbench.cmd');
  if FileExists(StopScript) then
    Exec(ExpandConstant('{cmd}'), '/c "' + StopScript + '"', '', SW_HIDE,
      ewWaitUntilTerminated, ExecResult);
  Result := '';
end;

// 安装后自检：关键文件是否被拦截
procedure CurStepChanged(CurStep: TSetupStep);
var
  Missing: String;
begin
  if CurStep = ssPostInstall then
  begin
    Missing := '';
    if not FileExists(ExpandConstant('{app}\runtime\dws.exe')) then
      Missing := Missing + #13#10 + '  - runtime\dws.exe (钉钉采集器)';
    if not FileExists(ExpandConstant('{app}\runtime\node.exe')) then
      Missing := Missing + #13#10 + '  - runtime\node.exe (运行环境)';

    if Missing <> '' then
      MsgBox('以下关键文件安装后不存在：' + Missing + #13#10#13#10 +
             '通常是杀毒软件拦截导致的。' + #13#10 +
             '请将安装目录加入杀毒软件白名单后重新安装。',
             mbError, MB_OK);
  end;
end;
