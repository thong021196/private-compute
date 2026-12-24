; Private Compute for Windows: turns an office PC into a computer its user can open from any browser.
; Built by build.sh (runs on Linux). Reads the connection code from its own file name, so people just press Install:
;   PrivateCompute-Setup_<gateway host[~port]>_<PCR-XXXX-XXXX-XXXX>.exe      ("http~~" before the host = plain http, labs)
; Silent: PrivateCompute-Setup.exe /S /SERVER=https://gateway.example.com /CODE=PCR-XXXX-XXXX-XXXX
Unicode true
!include MUI2.nsh
!include LogicLib.nsh
!include WordFunc.nsh
!include FileFunc.nsh
!include x64.nsh
!include WinVer.nsh
!include nsDialogs.nsh

!define APP "Private Compute"
!define SVC "pc-host"
!define UNINST "Software\Microsoft\Windows\CurrentVersion\Uninstall\PrivateCompute"
!define STATE "Software\PrivateCompute"
!define TS "SYSTEM\CurrentControlSet\Control\Terminal Server"

Name "${APP}"
OutFile "${OUT}"
InstallDir "$PROGRAMFILES64\PrivateCompute"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
BrandingText "${APP} ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APP}"
VIAddVersionKey "FileDescription" "${APP} setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "${APP}"

Var Server
Var Code
Var Awake
Var hServer
Var hCode
Var hAwake

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "$(WELCOME_T)"
!define MUI_WELCOMEPAGE_TEXT "$(WELCOME_D)"
!insertmacro MUI_PAGE_WELCOME
Page custom ConnectPage ConnectLeave
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "$(FINISH_T)"
!define MUI_FINISHPAGE_TEXT "$(FINISH_D)"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Vietnamese"

!macro T name en vi
  LangString ${name} ${LANG_ENGLISH} "${en}"
  LangString ${name} ${LANG_VIETNAMESE} "${vi}"
!macroend
!insertmacro T WELCOME_T "Open this computer from anywhere" "Mở máy tính này từ bất cứ đâu"
!insertmacro T WELCOME_D "This connects the computer to your company's Private Compute. You can then open it from any browser, after signing in.$\r$\n$\r$\nIt turns on Windows Remote Desktop for this computer only. No port is opened on your network, and nothing here is visible to others without your permission." "Phần mềm này kết nối máy với Private Compute của công ty. Sau đó bạn đăng nhập và mở máy từ mọi trình duyệt.$\r$\n$\r$\nPhần mềm bật Remote Desktop của Windows trên máy này. Không mở cổng nào ra mạng, và không ai xem được máy nếu bạn chưa đồng ý."
!insertmacro T CONNECT_T "Connect this computer" "Kết nối máy này"
!insertmacro T CONNECT_D "Usually already filled in. If not, copy both from the Add an office PC page." "Thường đã điền sẵn. Nếu chưa, chép từ trang Thêm máy tính công ty."
!insertmacro T L_SERVER "Company address" "Địa chỉ của công ty"
!insertmacro T L_CODE "Connection code" "Mã kết nối"
!insertmacro T L_AWAKE "Keep this computer awake while it is plugged in" "Không cho máy ngủ khi đang cắm điện"
!insertmacro T E_CODE "The connection code looks wrong. It has the form PCR-XXXX-XXXX-XXXX." "Mã kết nối chưa đúng. Mã có dạng PCR-XXXX-XXXX-XXXX."
!insertmacro T E_SERVER "Enter the company address, for example https://gateway.example.com" "Nhập địa chỉ của công ty, ví dụ https://gateway.example.com"
!insertmacro T E_HOME "This is Windows Home, which cannot be opened remotely. Upgrade to Windows Pro, then run this again." "Máy này dùng Windows Home, không mở từ xa được. Nâng cấp lên Windows Pro rồi chạy lại."
!insertmacro T E_WIN "Windows 10 or 11 (64-bit) is required." "Cần Windows 10 hoặc 11 (64-bit)."
!insertmacro T E_REG "This computer could not be connected.$\r$\n$\r$\n" "Chưa kết nối được máy này.$\r$\n$\r$\n"
!insertmacro T E_SVC "The background service could not be installed." "Không cài được dịch vụ chạy ngầm."
!insertmacro T FINISH_T "This computer is connected" "Máy đã kết nối"
!insertmacro T FINISH_D "Leave it switched on. Open it from any browser at your company's Private Compute, and sign in with the Windows account of this computer (it must have a password)." "Cứ để máy bật. Mở máy từ mọi trình duyệt trong Private Compute của công ty, đăng nhập bằng tài khoản Windows của máy này (tài khoản phải có mật khẩu)."

Function .onInit
  SetRegView 64
  SetShellVarContext all
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "$(E_WIN)" /SD IDOK
    SetErrorLevel 10
    Quit
  ${EndIf}
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "EditionID"
  StrCpy $1 $0 4
  ${If} $1 == "Core"
    MessageBox MB_ICONSTOP "$(E_HOME)" /SD IDOK
    SetErrorLevel 11
    Quit
  ${EndIf}
  StrCpy $Awake 1
  ; Command line first, then the file name.
  ${GetParameters} $R0
  ${GetOptions} $R0 "/SERVER=" $Server
  ${GetOptions} $R0 "/CODE=" $Code
  ${If} $Code == ""
    ${WordFind} "$EXEFILE" "_" "#" $0
    ${If} $0 >= 3
      ${WordFind} "$EXEFILE" "_" "+2" $1
      ${WordFind} "$EXEFILE" "_" "+3" $2
      StrCpy $Code $2 18
      StrCpy $3 $1 6
      ${If} $3 == "http~~"
        StrCpy $1 $1 "" 6
        StrCpy $4 "http://"
      ${Else}
        StrCpy $4 "https://"
      ${EndIf}
      ${WordReplace} "$1" "~" ":" "+" $1
      ${If} $Server == ""
        StrCpy $Server "$4$1"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} $Server == ""
    ReadRegStr $Server HKLM "${STATE}" "Server"
  ${EndIf}
  ${If} ${Silent}
    Call CheckInput
    Pop $0
    ${If} $0 != ""
      SetErrorLevel 12
      Quit
    ${EndIf}
  ${EndIf}
FunctionEnd

; Pushes an error text, or "" when server and code are usable (no code is fine when already connected: an upgrade).
Function CheckInput
  ${If} $Code == ""
  ${AndIf} ${FileExists} "$APPDATA\PrivateCompute\pc-host.json"
    Push ""
    Return
  ${EndIf}
  StrCpy $0 $Code 4
  StrLen $1 $Code
  ${If} $0 != "PCR-"
  ${OrIf} $1 != 18
    Push "$(E_CODE)"
    Return
  ${EndIf}
  StrCpy $0 $Server 4
  ${If} $0 != "http"
    Push "$(E_SERVER)"
    Return
  ${EndIf}
  Push ""
FunctionEnd

Function ConnectPage
  !insertmacro MUI_HEADER_TEXT "$(CONNECT_T)" "$(CONNECT_D)"
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 6u 100% 10u "$(L_SERVER)"
  Pop $0
  ${NSD_CreateText} 0 18u 100% 13u "$Server"
  Pop $hServer
  ${NSD_CreateLabel} 0 42u 100% 10u "$(L_CODE)"
  Pop $0
  ${NSD_CreateText} 0 54u 100% 13u "$Code"
  Pop $hCode
  ${NSD_CreateCheckbox} 0 82u 100% 12u "$(L_AWAKE)"
  Pop $hAwake
  ${If} $Awake == 1
    ${NSD_Check} $hAwake
  ${EndIf}
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^InstallBtn)"
  nsDialogs::Show
FunctionEnd

Function ConnectLeave
  ${NSD_GetText} $hServer $Server
  ${NSD_GetText} $hCode $Code
  ${NSD_GetState} $hAwake $Awake
  Call CheckInput
  Pop $0
  ${If} $0 != ""
    MessageBox MB_ICONEXCLAMATION "$0"
    Abort
  ${EndIf}
FunctionEnd

Section "Install"
  SetRegView 64
  SetShellVarContext all
  ; Upgrade: the service holds the files open.
  nsExec::ExecToLog 'sc.exe stop ${SVC}'
  Pop $0
  Sleep 1500
  SetOutPath "$INSTDIR\node"
  File "${BUILD}\node.exe"
  SetOutPath "$INSTDIR"
  File "${BUILD}\pc-host.mjs"
  File "${BUILD}\pc-host-service.exe"
  File "${BUILD}\LICENSE-node.txt"
  CreateDirectory "$APPDATA\PrivateCompute"
  ; The folder holds this computer's key: SYSTEM and Administrators only.
  nsExec::ExecToLog 'icacls.exe "$APPDATA\PrivateCompute" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F'
  Pop $0

  ; Remote Desktop on, with network-level authentication. The Windows firewall stays closed: only the local
  ; service talks to it, on this computer.
  ReadRegStr $0 HKLM "${STATE}" "Installed"
  ${If} $0 == ""
    ReadRegDWORD $0 HKLM "${TS}" "fDenyTSConnections"
    WriteRegDWORD HKLM "${STATE}" "RemoteDesktopWasOff" $0
  ${EndIf}
  WriteRegDWORD HKLM "${TS}" "fDenyTSConnections" 0
  WriteRegDWORD HKLM "${TS}\WinStations\RDP-Tcp" "UserAuthentication" 1
  nsExec::ExecToLog 'sc.exe start TermService'
  Pop $0
  ; The person at this PC may not be an administrator: let their account sign in remotely (S-1-5-32-555).
  ReadRegStr $1 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Authentication\LogonUI" "LastLoggedOnSAMUser"
  ${If} $1 != ""
    nsExec::ExecToLog `powershell.exe -NoProfile -NonInteractive -Command "Add-LocalGroupMember -SID S-1-5-32-555 -Member '$1' -ErrorAction SilentlyContinue"`
    Pop $0
  ${EndIf}
  ${If} $Awake == 1
    nsExec::ExecToLog 'powercfg.exe /change standby-timeout-ac 0'
    Pop $0
    nsExec::ExecToLog 'powercfg.exe /change hibernate-timeout-ac 0'
    Pop $0
  ${EndIf}

  ${If} $Code != ""
    ReadEnvStr $2 COMPUTERNAME
    nsExec::ExecToStack '"$INSTDIR\node\node.exe" "$INSTDIR\pc-host.mjs" register --platform pc --server "$Server" --code "$Code" --name "$2"'
    Pop $0
    Pop $1
    ${If} $0 != 0
      DetailPrint "$1"
      MessageBox MB_ICONSTOP "$(E_REG)$1" /SD IDOK
      SetErrorLevel 13
      Abort
    ${EndIf}
  ${EndIf}

  nsExec::ExecToStack 'sc.exe create ${SVC} binPath= "\"$INSTDIR\pc-host-service.exe\"" start= auto DisplayName= "Private Compute"'
  Pop $0
  Pop $1
  ${If} $0 != 0
  ${AndIf} $0 != 1073 ; already there (upgrade)
    MessageBox MB_ICONSTOP "$(E_SVC)$\r$\n$1" /SD IDOK
    SetErrorLevel 14
    Abort
  ${EndIf}
  nsExec::ExecToLog 'sc.exe description ${SVC} "Lets the user of this computer open it through Private Compute."'
  Pop $0
  nsExec::ExecToLog 'sc.exe failure ${SVC} reset= 86400 actions= restart/5000/restart/10000/restart/30000'
  Pop $0
  nsExec::ExecToLog 'sc.exe start ${SVC}'
  Pop $0

  WriteRegStr HKLM "${STATE}" "Installed" "${VERSION}"
  WriteRegStr HKLM "${STATE}" "Server" "$Server"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKLM "${UNINST}" "DisplayName" "${APP}"
  WriteRegStr HKLM "${UNINST}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINST}" "Publisher" "${APP}"
  WriteRegStr HKLM "${UNINST}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "${UNINST}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKLM "${UNINST}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST}" "NoRepair" 1
  SetErrorLevel 0
SectionEnd

Section "Uninstall"
  SetRegView 64
  SetShellVarContext all
  nsExec::ExecToLog 'sc.exe stop ${SVC}'
  Pop $0
  Sleep 2000
  nsExec::ExecToLog 'sc.exe delete ${SVC}'
  Pop $0
  ; Put Remote Desktop back the way it was.
  ReadRegDWORD $0 HKLM "${STATE}" "RemoteDesktopWasOff"
  ${If} $0 == 1
    WriteRegDWORD HKLM "${TS}" "fDenyTSConnections" 1
  ${EndIf}
  RMDir /r "$INSTDIR"
  RMDir /r "$APPDATA\PrivateCompute"
  DeleteRegKey HKLM "${STATE}"
  DeleteRegKey HKLM "${UNINST}"
SectionEnd
