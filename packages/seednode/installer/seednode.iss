; sApps Seednode installer (Inno Setup 6). Built by build.mjs, which stages the files in .\staging first.
; Three questions only: name, passphrase (twice), public address choice. Everything else has a safe default.
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{6E0B2E5A-6C1F-4B6B-9A53-5F1B7A2D9C41}
AppName=sApps Seednode
AppVersion={#AppVersion}
AppPublisher=sApps
DefaultDirName={autopf}\sApps Seednode
DisableProgramGroupPage=yes
DisableDirPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=out
OutputBaseFilename=sApps-Seednode-Setup-{#AppVersion}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=sApps Seednode
; Unsigned for now: Windows SmartScreen will warn. See README.md.

[Files]
Source: "staging\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
; The "Is it working?" check: opens the live page when it answers, else the saved page (open-status.cmd, a plain batch file that needs no script permission).
Name: "{commonprograms}\sApps Seednode\Is my Seednode working?"; Filename: "{app}\open-status.cmd"; IconFilename: "{sys}\shell32.dll"; IconIndex: 220; Flags: runminimized
Name: "{commonprograms}\sApps Seednode\Remove sApps Seednode"; Filename: "{uninstallexe}"

[Run]
Filename: "{app}\open-status.cmd"; Description: "Check that my Seednode is working"; Flags: postinstall nowait skipifsilent runminimized
Filename: "{win}\notepad.exe"; Parameters: """{commonappdata}\sApps\Seednode\status\connection-code.txt"""; Description: "Show my connection code"; Flags: postinstall nowait skipifsilent unchecked; Check: CodeFileReady

[UninstallRun]
Filename: "{app}\sapps-seednode.exe"; Parameters: "stop"; RunOnceId: "StopSeednodeService"; Flags: runhidden waituntilterminated
Filename: "{app}\sapps-seednode-tunnel.exe"; Parameters: "stop"; RunOnceId: "StopTunnelService"; Flags: runhidden waituntilterminated
Filename: "{app}\sapps-seednode.exe"; Parameters: "uninstall"; RunOnceId: "RemoveSeednodeService"; Flags: runhidden waituntilterminated
Filename: "{app}\sapps-seednode-tunnel.exe"; Parameters: "uninstall"; RunOnceId: "RemoveTunnelService"; Flags: runhidden waituntilterminated

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
; Always removed, even when the key is kept: pages and logs that would show an old, wrong answer after a new install.
Type: filesandordirs; Name: "{commonappdata}\sApps\Seednode\status"
Type: filesandordirs; Name: "{commonappdata}\sApps\Seednode\logs"
Type: files; Name: "{commonappdata}\sApps\Seednode\data\cloudflared-quick.yml"
Type: files; Name: "{commonappdata}\sApps\Seednode\data\cloudflared.pid"

[Code]
function SetEnvironmentVariableW(Name, Value: String): Boolean;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';

var
  NamePage, PassPage: TInputQueryWizardPage;
  AddrPage: TWizardPage;
  RadioAuto, RadioOwn: TNewRadioButton;
  OwnEdit: TNewEdit;
  PurgeData: Boolean;
  NeedPass: Boolean;

function CodeFilePath: String;
begin
  Result := ExpandConstant('{commonappdata}\sApps\Seednode\status\connection-code.txt');
end;

function CodeFileReady: Boolean;
begin
  Result := FileExists(CodeFilePath);
end;

function DataRoot: String;
begin
  Result := ExpandConstant('{commonappdata}\sApps\Seednode');
end;

function PassFile: String;
begin
  Result := DataRoot + '\secrets\seednode.pass.dpapi';
end;

function IsUpgrade: Boolean;
begin
  Result := FileExists(DataRoot + '\config\seednode.json') and FileExists(PassFile);
end;

function OnlyChars(const S, Allowed: String): Boolean;
var
  I: Integer;
begin
  Result := S <> '';
  for I := 1 to Length(S) do
    if Pos(S[I], Allowed) = 0 then
    begin
      Result := False;
      Exit;
    end;
end;

// The service writes this when the saved passphrase does not open the key. Setup then asks for the passphrase again (and nothing else).
function SavedPassphraseIsWrong: Boolean;
var
  Raw: AnsiString;
begin
  Result := LoadStringFromFile(DataRoot + '\status\health.json', Raw) and (Pos('"problem":"bad_passphrase"', String(Raw)) > 0);
end;

procedure InitializeWizard;
begin
  NeedPass := IsUpgrade and SavedPassphraseIsWrong;
  NamePage := CreateInputQueryPage(wpWelcome, 'Name your Seednode',
    'What should we call it?',
    'Use letters, numbers, dots, dashes or underscores, for example: shop-seednode');
  NamePage.Add('Name:', False);
  NamePage.Values[0] := 'my-seednode';

  PassPage := CreateInputQueryPage(NamePage.ID, 'Choose a passphrase',
    'It locks your Seednode''s secret key.',
    'Use at least 10 characters. Write it down and keep it safe: nobody can recover it for you.');
  if NeedPass then
    PassPage.SubCaptionLabel.Caption := 'Your Seednode could not open its key. Type the passphrase you chose when you first set it up.';
  PassPage.Add('Passphrase:', True);
  PassPage.Add('Type it again:', True);

  AddrPage := CreateCustomPage(PassPage.ID, 'How will others reach your Seednode?',
    'Pick one. Most people should keep the first choice.');
  RadioAuto := TNewRadioButton.Create(AddrPage);
  RadioAuto.Parent := AddrPage.Surface;
  RadioAuto.Left := 0;
  RadioAuto.Top := ScaleY(8);
  RadioAuto.Width := AddrPage.SurfaceWidth;
  RadioAuto.Caption := 'Automatic (recommended). No router settings and no account needed.';
  RadioAuto.Checked := True;
  RadioOwn := TNewRadioButton.Create(AddrPage);
  RadioOwn.Parent := AddrPage.Surface;
  RadioOwn.Left := 0;
  RadioOwn.Top := ScaleY(40);
  RadioOwn.Width := AddrPage.SurfaceWidth;
  RadioOwn.Caption := 'I have my own address (advanced)';
  OwnEdit := TNewEdit.Create(AddrPage);
  OwnEdit.Parent := AddrPage.Surface;
  OwnEdit.Left := ScaleX(20);
  OwnEdit.Top := ScaleY(66);
  OwnEdit.Width := AddrPage.SurfaceWidth - ScaleX(20);
  OwnEdit.Text := '';
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  // An upgrade keeps the answers from the first install.
  Result := IsUpgrade and ((PageID = NamePage.ID) or ((PageID = PassPage.ID) and not NeedPass) or (PageID = AddrPage.ID));
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = NamePage.ID then
  begin
    if (Length(NamePage.Values[0]) > 64) or not OnlyChars(NamePage.Values[0],
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-') then
    begin
      MsgBox('Please use only letters, numbers, dots, dashes or underscores (up to 64 characters).', mbError, MB_OK);
      Result := False;
    end;
  end
  else if CurPageID = PassPage.ID then
  begin
    if Length(PassPage.Values[0]) < 10 then
    begin
      MsgBox('The passphrase needs at least 10 characters.', mbError, MB_OK);
      Result := False;
    end
    else if PassPage.Values[0] <> PassPage.Values[1] then
    begin
      MsgBox('The two passphrases are not the same. Please type them again.', mbError, MB_OK);
      Result := False;
    end;
  end
  else if CurPageID = AddrPage.ID then
  begin
    if RadioOwn.Checked and ((Length(OwnEdit.Text) > 300) or (Copy(OwnEdit.Text, 1, 1) <> '/') or not OnlyChars(OwnEdit.Text,
      'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._:-')) then
    begin
      MsgBox('Type your address the way it was given to you. It starts with a slash, for example /dns4/seed.example.com/tcp/443/tls/ws', mbError, MB_OK);
      Result := False;
    end;
  end;
end;

procedure RunOrFail(const Exe, Params, Problem: String);
var
  Code: Integer;
begin
  if not Exec(Exe, Params, ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    RaiseException(Problem);
end;

procedure Restrict(const Dir: String);
var
  Code: Integer;
begin
  // Only SYSTEM and Administrators may read the folder.
  if not Exec(ExpandConstant('{sys}\icacls.exe'), '"' + Dir + '" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F',
    '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    RaiseException('Could not protect the Seednode folders.');
end;

function Slashes(const S: String): String;
begin
  Result := S;
  StringChangeEx(Result, '\', '/', True);
end;

const
  TunnelJson = '{"mode": "service", "metricsPort": 4198, "serviceName": "sapps-seednode-tunnel", "logFile": "../logs/sapps-seednode-tunnel.err.log"}';
  OldTunnelJson = '"tunnel": {"mode": "quick"}';

// An upgrade from 0.1.0 keeps the owner's answers but moves the tunnel out of the Seednode into its own service.
procedure MoveTunnelToService;
var
  Raw: AnsiString;
  Text: String;
begin
  if not LoadStringFromFile(DataRoot + '\config\seednode.json', Raw) then Exit;
  Text := String(Raw);
  if StringChangeEx(Text, OldTunnelJson, '"tunnel": ' + TunnelJson, True) > 0 then
    SaveStringToFile(DataRoot + '\config\seednode.json', AnsiString(Text), False);
end;

function UsesTunnelService: Boolean;
var
  Raw: AnsiString;
begin
  Result := LoadStringFromFile(DataRoot + '\config\seednode.json', Raw) and (Pos('"mode": "service"', String(Raw)) > 0);
end;

// Stop both services before files are replaced (an upgrade over a running Seednode). Errors are ignored: there may be none yet.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  Exec(ExpandConstant('{app}\sapps-seednode.exe'), 'stop', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Exec(ExpandConstant('{app}\sapps-seednode-tunnel.exe'), 'stop', '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

procedure WriteConfig;
var
  Tpl, Extra, Listen: String;
  Raw: AnsiString;
begin
  if not LoadStringFromFile(ExpandConstant('{app}\app\seednode.config.template.json'), Raw) then
    RaiseException('Setup files are damaged. Please download the installer again.');
  Tpl := String(Raw);
  if RadioOwn.Checked then
  begin
    // Own address: listen on the network and announce the address given.
    Listen := '/ip4/0.0.0.0/tcp/4100';
    Extra := ', "announceAddrs": ["' + OwnEdit.Text + '"], "health": {"port": 4199, "statusFile": "../status/health.json"}';
  end
  else
  begin
    // Automatic: a Cloudflare quick tunnel (cloudflared.exe, its own service sapps-seednode-tunnel) reaches the local listener. No router port is opened.
    Listen := '/ip4/127.0.0.1/tcp/4100/ws';
    Extra := ', "tunnel": ' + TunnelJson + ', "health": {"port": 4199, "statusFile": "../status/health.json"}';
  end;
  StringChangeEx(Tpl, '{{NAME}}', NamePage.Values[0], True);
  StringChangeEx(Tpl, '{{EXTRA}}', Extra, True);
  StringChangeEx(Tpl, '{{DATA_DIR}}', Slashes(DataRoot + '\data'), True);
  StringChangeEx(Tpl, '{{KEYS_DIR}}', Slashes(DataRoot + '\keys'), True);
  StringChangeEx(Tpl, '{{LISTEN}}', Listen, True);
  if not SaveStringToFile(DataRoot + '\config\seednode.json', AnsiString(Tpl), False) then
    RaiseException('Could not write the Seednode settings.');
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Node, Svc, Tun: String;
  Code, Wait: Integer;
begin
  if CurStep <> ssPostInstall then Exit;
  Node := ExpandConstant('{app}\node.exe');
  Svc := ExpandConstant('{app}\sapps-seednode.exe');
  if not IsUpgrade then
  begin
    ForceDirectories(DataRoot + '\config');
    ForceDirectories(DataRoot + '\data');
    ForceDirectories(DataRoot + '\keys');
    ForceDirectories(DataRoot + '\logs');
    ForceDirectories(DataRoot + '\secrets');
    Restrict(DataRoot + '\secrets');
    Restrict(DataRoot + '\keys');
    WriteConfig;
  end;
  if (not IsUpgrade) or NeedPass then
  begin
    // The passphrase goes to the child in its environment only, then is cleared. It is never on a command line or in a file in clear.
    SetEnvironmentVariableW('SAPPS_NEW_PASS', PassPage.Values[0]);
    try
      RunOrFail(Node, '"' + ExpandConstant('{app}\app\seednode.mjs') + '" --store-passphrase "' + PassFile + '"',
        'Could not protect the passphrase.');
    finally
      SetEnvironmentVariableW('SAPPS_NEW_PASS', '');
    end;
  end;
  ForceDirectories(DataRoot + '\logs'); // the logs folder is removed with the program, even when the key is kept
  ForceDirectories(DataRoot + '\status');
  if IsUpgrade then MoveTunnelToService;
  // Replace the services if older ones are there (errors ignored), then install and start. The tunnel goes first so the name is ready when the Seednode looks.
  Tun := ExpandConstant('{app}\sapps-seednode-tunnel.exe');
  Exec(Svc, 'stop', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Exec(Svc, 'uninstall', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Exec(Tun, 'stop', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Exec(Tun, 'uninstall', '', SW_HIDE, ewWaitUntilTerminated, Code);
  if UsesTunnelService then
  begin
    RunOrFail(Tun, 'install', 'Could not add the Seednode tunnel to Windows services.');
    Exec(Tun, 'start', '', SW_HIDE, ewWaitUntilTerminated, Code);
  end;
  DeleteFile(CodeFilePath); // an old code names an old address
  RunOrFail(Svc, 'install', 'Could not add the Seednode to Windows services.');
  if not Exec(Svc, 'start', '', SW_HIDE, ewWaitUntilTerminated, Code) then
    MsgBox('The Seednode was installed but did not start yet. Restart the PC, or run Setup again.', mbInformation, MB_OK)
  else
  begin
    // The public address needs a few seconds. Wait up to 60 s so the last page can show the code.
    Wait := 0;
    while (not FileExists(CodeFilePath)) and (Wait < 60) do
    begin
      Sleep(1000);
      Wait := Wait + 1;
    end;
  end;
end;

function InitializeUninstall: Boolean;
begin
  Result := True;
  // Default (Yes, and silent uninstall) keeps the key, so a later install gives the same connection code.
  if UninstallSilent then
    PurgeData := ExpandConstant('{param:PURGE|0}') = '1'
  else
    PurgeData := MsgBox('sApps Seednode will be removed from this computer.'#13#10#13#10 +
      'Do you want to keep your Seednode''s key and settings?'#13#10#13#10 +
      'Choose Yes if you may install it again later. Your connection code then stays the same.'#13#10 +
      'Choose No if you are finished with this Seednode. Everything is removed.',
      mbConfirmation, MB_YESNO or MB_DEFBUTTON1) = IDNO;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if (CurUninstallStep = usPostUninstall) and PurgeData then
  begin
    DelTree(DataRoot, True, True, True);
    RemoveDir(ExpandConstant('{commonappdata}\sApps'));
  end;
end;
