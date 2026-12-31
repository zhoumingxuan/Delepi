Unicode true
RequestExecutionLevel user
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
  ; 新进程不能继承更新器的临时管道和 Electron 的 Node 运行模式。
  System::Call 'kernel32::SetEnvironmentVariableW(w "DELEPI_UPDATE_PIPE", p 0) i'
  System::Call 'kernel32::SetEnvironmentVariableW(w "DELEPI_UPDATE_NONCE", p 0) i'
  System::Call 'kernel32::SetEnvironmentVariableW(w "DELEPI_UPDATE_DIR", p 0) i'
  System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", p 0) i.r0'
  StrCmp $0 0 launchFailed
  ClearErrors
  Exec '"$INSTDIR\Delepi.exe"'
  IfErrors launchFailed
  Return
launchFailed:
  MessageBox MB_ICONEXCLAMATION "更新已完成，请手动启动 Delepi。"
FunctionEnd

Function .onInit
  SetRegView 64
  ; 从应用内更新时，仅在已注册的安装位置中匹配发起更新的副本。
  ReadEnvStr $3 DELEPI_UPDATE_DIR
  SetShellVarContext current
  ReadRegStr $INSTDIR HKCU "Software\${APP_GUID}" "InstallLocation"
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
  SetOutPath "$work"
  File /r "${PAYLOAD}\*.*"
  IfErrors cleanup
  SetOutPath "$work\runtime"
  CopyFiles /SILENT "$INSTDIR\Delepi.exe" "$OUTDIR"
  CopyFiles /SILENT "$INSTDIR\*.dll" "$OUTDIR"
  CopyFiles /SILENT "$INSTDIR\icudtl.dat" "$OUTDIR"
  CopyFiles /SILENT "$INSTDIR\*.bin" "$OUTDIR"
  IfErrors cleanup
  DetailPrint "正在校验并更新 Delepi $installed → ${VERSION}"
  System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", w "1") i.r0'
  StrCmp $0 0 cleanup
  StrCpy $reason "更新未完成。请退出 Delepi 后重试。"
  ClearErrors
  ExecWait '"$OUTDIR\Delepi.exe" "$work\worker.cjs" "$INSTDIR" "$EXEDIR" "$installed"' $0
  IfErrors cleanup
  ${If} $0 == 0
    !insertmacro DelepiStartMenuIcon "$SMPROGRAMS\Delepi.lnk"
    WriteRegStr SHELL_CONTEXT "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_GUID}" "DisplayVersion" "${VERSION}"
    StrCpy $reason ""
  ${ElseIf} ${FileExists} "$work\failure.txt"
    FileOpen $1 "$work\failure.txt" r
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
