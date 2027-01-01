Unicode true
; 兼容旧客户端通过 CreateProcess 启动。外层只负责 UAC 和原用户上下文，更新必须由管理员进程执行。
RequestExecutionLevel user
!addplugindir /x86-unicode "${PLUGINS}"
!include "${UAC_HEADER}"
Name "Delepi ${VERSION}"
OutFile "${OUTPUT}"
Icon "${ICON}"
SetCompressor /SOLID lzma
ShowInstDetails show
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "${__FILEDIR__}\..\..\resources\start-menu.nsh"
!define MUI_ICON "${ICON}"
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "更新完成"
!define MUI_FINISHPAGE_TEXT "Delepi 已更新至 ${VERSION}。"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 Delepi"
!define MUI_FINISHPAGE_RUN_FUNCTION "LaunchDelepi"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "SimpChinese"

; electron-builder 对 com.delepi.app 生成的安装键，旧版与当前版本共用。
!define APP_GUID "092ed41b-b978-55aa-a051-65c56f96ba88"
Var work
Var installed
Var reason

Function LaunchDelepi
  ${If} ${UAC_IsInnerInstance}
    !insertmacro UAC_AsUser_Call Function LaunchAsOriginalUser ${UAC_SYNCINSTDIR}
  ${Else}
    Call LaunchAsOriginalUser
  ${EndIf}
FunctionEnd

Function LaunchAsOriginalUser
  ; 新进程不能继承更新器的临时管道和 Electron 的 Node 运行模式。
  System::Call 'kernel32::SetEnvironmentVariableW(w "DELEPI_UPDATE_PIPE", p 0) i'
  System::Call 'kernel32::SetEnvironmentVariableW(w "DELEPI_UPDATE_NONCE", p 0) i'
  System::Call 'kernel32::SetEnvironmentVariableW(w "DELEPI_UPDATE_DIR", p 0) i'
  System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", p 0) i'
  ClearErrors
  Exec '"$INSTDIR\Delepi.exe"'
  IfErrors launchFailed
  Return
launchFailed:
  MessageBox MB_ICONEXCLAMATION "更新已完成，请手动启动 Delepi。"
FunctionEnd

Function ReadLaunchContext
  SetRegView 64
  ReadEnvStr $1 DELEPI_UPDATE_PIPE
  ReadEnvStr $2 DELEPI_UPDATE_NONCE
  ReadEnvStr $3 DELEPI_UPDATE_DIR
  ReadRegStr $4 HKCU "Software\${APP_GUID}" "InstallLocation"
FunctionEnd

Function .onInit
  !insertmacro UAC_RunElevated
  ${If} $0 == 1223
    Quit
  ${ElseIf} $0 != 0
    MessageBox MB_ICONSTOP "未能取得管理员权限（$0），更新未开始。"
    Abort
  ${ElseIf} $1 == 1
    Quit
  ${ElseIf} $3 != 1
    MessageBox MB_ICONSTOP "更新 Delepi 需要管理员权限。"
    Abort
  ${EndIf}

  ; 提权可能切换账户，管道、一次性凭据及原用户安装位置从外层读取，不写入命令行。
  SetRegView 64
  ${If} ${UAC_IsInnerInstance}
    !insertmacro UAC_AsUser_Call Function ReadLaunchContext ${UAC_SYNCREGISTERS}
  ${Else}
    Call ReadLaunchContext
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariableW(w "DELEPI_UPDATE_PIPE", w r1) i'
  System::Call 'kernel32::SetEnvironmentVariableW(w "DELEPI_UPDATE_NONCE", w r2) i'
  ; 从应用内更新时，仅在已注册的安装位置中匹配发起更新的副本。
  SetShellVarContext current
  StrCpy $INSTDIR $4
  ${If} $3 != ""
  ${AndIf} $INSTDIR != $3
    StrCpy $INSTDIR ""
  ${EndIf}
  ${If} $INSTDIR == ""
    SetShellVarContext all
    ReadRegStr $INSTDIR HKLM "Software\${APP_GUID}" "InstallLocation"
  ${EndIf}
  ${If} $3 != ""
  ${AndIf} $INSTDIR != $3
    MessageBox MB_ICONSTOP "未找到发起更新的安装位置。请使用完整安装包。"
    Abort
  ${EndIf}
  ${If} $INSTDIR == ""
  ${OrIfNot} ${FileExists} "$INSTDIR\Delepi.exe"
  ${OrIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
    MessageBox MB_ICONSTOP "未找到已安装的 Delepi。请使用完整安装包。"
    Abort
  ${EndIf}
  ClearErrors
  GetDLLVersion "$INSTDIR\Delepi.exe" $0 $1
  IfErrors 0 +3
    MessageBox MB_ICONSTOP "无法读取 Delepi 的版本。请使用完整安装包。"
    Abort
  IntOp $2 $0 >> 16
  IntOp $3 $0 & 0xFFFF
  IntOp $4 $1 >> 16
  StrCpy $installed "$2.$3.$4"
FunctionEnd

Section
  ; 暂存和回滚都在安装盘。独立运行时避免占用即将替换的 Delepi.exe 和 DLL。
  StrCpy $reason "无法准备更新文件。请检查安装目录的写入权限和可用空间。"
  ClearErrors
  GetTempFileName $work "$INSTDIR"
  IfErrors failed
  Delete "$work"
  CreateDirectory "$work"
  IfErrors failed
  SetOutPath "$work\new"
  File /r "${PAYLOAD}\new\*.*"
  IfErrors cleanup
  ; 提权进程仅运行从本包解出的脚本和运行时，不从用户安装目录加载代码。
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\updater"
  File "${PAYLOAD}\worker.cjs"
  File "${PAYLOAD}\plan.json"
  File "${PAYLOAD}\stop-installed.ps1"
  File "${PAYLOAD}\new\Delepi.exe"
  File "${PAYLOAD}\new\*.dll"
  File "${PAYLOAD}\new\icudtl.dat"
  File /nonfatal "${PAYLOAD}\new\*.bin"
  IfErrors cleanup
  DetailPrint "正在校验并更新 Delepi $installed → ${VERSION}"
  System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", w "1") i.r0'
  StrCmp $0 0 cleanup
  StrCpy $reason "更新未完成。请退出 Delepi 后重试。"
  ClearErrors
  ExecWait '"$OUTDIR\Delepi.exe" "$OUTDIR\worker.cjs" "$INSTDIR" "$work" "$installed"' $0
  IfErrors cleanup
  ${If} $0 == 0
    !insertmacro DelepiStartMenuIcon "$SMPROGRAMS\Delepi.lnk"
    WriteRegStr SHELL_CONTEXT "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_GUID}" "DisplayVersion" "${VERSION}"
    StrCpy $reason ""
  ${ElseIf} ${FileExists} "$OUTDIR\failure.txt"
    FileOpen $1 "$OUTDIR\failure.txt" r
    FileReadUTF16LE $1 $2
    FileClose $1
    ${If} $2 != ""
      StrCpy $reason $2
    ${EndIf}
  ${EndIf}
cleanup:
  SetOutPath "$INSTDIR"
  ; 回滚未完成时保留日志和旧文件。
  ${IfNot} ${FileExists} "$work\pending.json"
    RMDir /r "$work"
  ${EndIf}
  StrCmp $reason "" done
failed:
  MessageBox MB_ICONSTOP "$reason"
  SetErrorLevel 1
  Abort
done:
SectionEnd
