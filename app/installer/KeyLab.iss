; KeyLab installer (Inno Setup 6/7)
; Build: ISCC.exe /DMyAppExe=<path to KeyLab.exe> KeyLab.iss
; Output goes to the folder that contains the app folder (../..).
; Never change AppId or the default folder: they are what makes a newer setup replace the installed KeyLab.
; Tests pass /DMyAppId=... /DMyAppName=... so that they do not touch a real installation.

#ifndef MyAppExe
  #define MyAppExe "..\..\KeyLab.exe"
#endif

#ifndef MyAppName
  #define MyAppName "KeyLab"
#endif
#ifndef MyAppId
  #define MyAppId "{BC86D721-F607-4243-B92E-6E044DBF750E}"
#endif
#define MyAppVersion "0.4.0"
#define MyAppPublisher "KeyLab"
#define MyAppExeName "KeyLab.exe"
#define MyWindowClass "Tauri Window"

[Setup]
AppId={{#MyAppId}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
; One place per user, no questions: a second copy cannot appear.
DisableDirPage=yes
SetupMutex={#MyAppName}Setup
OutputDir=..\..
OutputBaseFilename=KeyLab-Setup-{#MyAppVersion}
SetupIconFile=..\icons\icon.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no
VersionInfoVersion={#MyAppVersion}
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersion}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
SetupAppTitle=Cài đặt
SetupWindowTitle={#MyAppName} {#MyAppVersion}
ButtonBack=< &Quay lại
ButtonNext=&Tiếp tục
ButtonInstall=&Cài đặt
ButtonCancel=Hủy
ButtonYes=&Có
ButtonNo=&Không
ButtonFinish=&Xong
ExitSetupTitle=Thoát
ExitSetupMessage=KeyLab chưa được cài xong. Vẫn thoát?
WizardSelectTasks=Cài KeyLab
SelectTasksDesc=Chọn thêm nếu bạn muốn.
SelectTasksLabel2=Bấm Tiếp tục khi đã chọn xong.
WizardReady=Sẵn sàng cài đặt
ReadyLabel1=KeyLab {#MyAppVersion} sẽ được cài vào máy tính này.
ReadyLabel2a=Bấm Cài đặt để bắt đầu.
ReadyLabel2b=Bấm Cài đặt để bắt đầu.
ReadyMemoDir=Thư mục:
ReadyMemoGroup=Trong menu Start:
ReadyMemoTasks=Thêm:
WizardPreparing=Đang chuẩn bị
PreparingDesc=Chờ một chút.
ApplicationsFound=Các ứng dụng sau đang dùng KeyLab. Hãy để bộ cài tự đóng chúng.
ApplicationsFound2=Các ứng dụng sau đang dùng KeyLab. Hãy để bộ cài tự đóng chúng.
CloseApplications=&Tự đóng các ứng dụng này
DontCloseApplications=&Không đóng
WizardInstalling=Đang cài đặt
InstallingLabel=Chờ một chút, chỉ mất vài giây.
StatusClosingApplications=Đang đóng KeyLab…
StatusCreateDirs=Đang tạo thư mục…
StatusExtractFiles=Đang chép file…
StatusCreateIcons=Đang tạo biểu tượng…
StatusCreateRegistryEntries=Đang ghi thông tin cài đặt…
StatusSavingUninstall=Đang ghi thông tin gỡ cài đặt…
StatusRunProgram=Đang hoàn tất…
FinishedHeadingLabel=Đã cài xong KeyLab
FinishedLabel=KeyLab {#MyAppVersion} đã sẵn sàng.
FinishedLabelNoIcons=KeyLab {#MyAppVersion} đã sẵn sàng.
ClickFinish=
ConfirmUninstall=Gỡ %1 khỏi máy tính này?
UninstalledAll=Đã gỡ %1.
WizardUninstalling=Đang gỡ
StatusUninstalling=Đang gỡ %1…
UninstallStatusLabel=Chờ một chút, đang gỡ %1.
UninstallAppFullTitle=Gỡ %1

[Tasks]
Name: "desktopicon"; Description: "Tạo biểu tượng ngoài màn hình"; GroupDescription: "Biểu tượng:"; Flags: unchecked

[Files]
Source: "{#MyAppExe}"; DestDir: "{app}"; Flags: ignoreversion

; The shortcuts carry the version, so an update takes the older ones away.
[InstallDelete]
Type: files; Name: "{autodesktop}\{#MyAppName}.lnk"
Type: files; Name: "{autodesktop}\{#MyAppName} ?.?.?.lnk"
Type: files; Name: "{autodesktop}\{#MyAppName} ?.??.?.lnk"
Type: files; Name: "{autodesktop}\{#MyAppName} ?.?.??.lnk"
Type: files; Name: "{group}\{#MyAppName}.lnk"
Type: files; Name: "{group}\{#MyAppName} ?.?.?.lnk"
Type: files; Name: "{group}\{#MyAppName} ?.??.?.lnk"
Type: files; Name: "{group}\{#MyAppName} ?.?.??.lnk"

[Icons]
Name: "{group}\{#MyAppName} {#MyAppVersion}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\Gỡ {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName} {#MyAppVersion}"; Filename: "{app}\{#MyAppExeName}"; Check: WantDesktopIcon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "Mở {#MyAppName}"; Flags: nowait postinstall skipifsilent

[Code]
function FindWindowW(ClassName, Title: String): HWND; external 'FindWindowW@user32.dll stdcall';

var
  OldVersion: String; { version already installed, '' on a first install }
  OldNumber: Int64;
  HadDesktopIcon: Boolean;

function IsUpdate: Boolean;
begin
  Result := OldVersion <> '';
end;

{ The installed file itself is asked, so this works even when Windows lost the installation record. }
procedure FindInstalled;
var
  Exe: String;
begin
  Exe := AddBackslash(WizardDirValue) + '{#MyAppExeName}';
  if FileExists(Exe) and GetPackedVersion(Exe, OldNumber) then begin
    OldVersion := VersionToStr(OldNumber);
    if Copy(OldVersion, Length(OldVersion) - 1, 2) = '.0' then
      OldVersion := Copy(OldVersion, 1, Length(OldVersion) - 2);
  end;
end;

{ Setups before 0.3.0 could also install for all users. That copy has to go, or there would be two. }
function InitializeSetup: Boolean;
var
  Key, Uninstaller: String;
  Root, I, Code: Integer;
begin
  Result := True;
  Key := 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#MyAppId}_is1';
  for I := 0 to 1 do begin
    if I = 0 then Root := HKLM32 else Root := HKLM64;
    if not RegQueryStringValue(Root, Key, 'UninstallString', Uninstaller) then Continue;
    if SuppressibleMsgBox('Máy này có một bản KeyLab cũ cài cho mọi người dùng. Bộ cài sẽ gỡ bản đó rồi cài bản {#MyAppVersion}, profile đèn vẫn được giữ. Windows có thể hỏi quyền.', mbInformation, MB_OKCANCEL, IDOK) = IDOK then
      ShellExec('', RemoveQuotes(Uninstaller), '/SILENT', '', SW_SHOW, ewWaitUntilTerminated, Code);
    Result := not RegValueExists(Root, Key, 'UninstallString');
    if not Result then Exit;
  end;
end;

function DesktopIconExists: Boolean;
var
  F: TFindRec;
begin
  Result := FileExists(ExpandConstant('{autodesktop}\{#MyAppName}.lnk'));
  if not Result and FindFirst(ExpandConstant('{autodesktop}\{#MyAppName} ?.*.lnk'), F) then begin
    Result := True;
    FindClose(F);
  end;
end;

{ First install: as ticked. Update: only if there is one now. }
function WantDesktopIcon: Boolean;
begin
  if IsUpdate then Result := HadDesktopIcon else Result := WizardIsTaskSelected('desktopicon');
end;

procedure InitializeWizard;
begin
  FindInstalled;
  HadDesktopIcon := DesktopIconExists;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  { An update keeps the choices, shortcuts and folder of the first install. }
  Result := IsUpdate and (PageID = wpSelectTasks);
end;

procedure CurPageChanged(CurPageID: Integer);
var
  Verb, What: String;
  New: Int64;
begin
  if not IsUpdate then Exit;
  StrToVersion('{#MyAppVersion}.0', New);
  Verb := 'Cập nhật';
  What := 'KeyLab ' + OldVersion + ' trên máy này sẽ được thay bằng bản {#MyAppVersion}.';
  if ComparePackedVersion(OldNumber, New) = 0 then begin
    Verb := 'Cài lại';
    What := 'KeyLab {#MyAppVersion} đã có trên máy này và sẽ được cài lại.';
  end else if ComparePackedVersion(OldNumber, New) > 0 then begin
    Verb := 'Cài bản cũ';
    What := 'Máy này đang có KeyLab ' + OldVersion + ', mới hơn bản {#MyAppVersion} trong bộ cài này.';
  end;
  if CurPageID = wpReady then begin
    WizardForm.PageNameLabel.Caption := Verb + ' KeyLab';
    WizardForm.PageDescriptionLabel.Caption := What;
    WizardForm.ReadyLabel.AutoSize := False;
    WizardForm.ReadyLabel.Height := ScaleY(130);
    WizardForm.ReadyLabel.Caption := 'KeyLab đang mở sẽ được đóng lại.' + #13#10#13#10 + 'Được giữ nguyên:' + #13#10 + '  - Profile đèn và màu từng phím' + #13#10 + '  - Các file JSON đã nạp' + #13#10 + '  - Thư mục cài đặt' + #13#10#13#10 + 'Biểu tượng ngoài màn hình sẽ đổi tên thành {#MyAppName} {#MyAppVersion}.';
    WizardForm.NextButton.Caption := '&' + Verb;
  end else if CurPageID = wpInstalling then
    WizardForm.PageNameLabel.Caption := 'Đang cập nhật'
  else if CurPageID = wpFinished then begin
    WizardForm.FinishedHeadingLabel.Caption := 'KeyLab đã là bản {#MyAppVersion}';
    WizardForm.FinishedLabel.Caption := 'Cài đặt và profile đèn của bạn vẫn còn nguyên.';
  end;
end;

{ Asks an open KeyLab to close by itself, so that it can finish its work with the keyboard. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  W: HWND;
  I: Integer;
begin
  Result := '';
  W := FindWindowW('{#MyWindowClass}', 'KeyLab');
  if W = 0 then Exit;
  PostMessage(W, 16 { WM_CLOSE }, 0, 0);
  for I := 1 to 50 do begin
    if FindWindowW('{#MyWindowClass}', 'KeyLab') = 0 then Break;
    Sleep(100);
  end;
  Sleep(700);
end;
