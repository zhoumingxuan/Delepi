!include "${PROJECT_DIR}\resources\start-menu.nsh"

; 首次安装没有旧程序。覆盖安装与卸载只处理目标目录中的进程。
!macro customCheckAppRunning
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${OrIf} ${FileExists} "$INSTDIR\resources\delepi-build.json"
    InitPluginsDir
    File "/oname=$PLUGINSDIR\stop-installed.ps1" "${PROJECT_DIR}\scripts\windows\stop-installed.ps1"
    ; 32 位 NSIS 通过 Sysnative 启动 64 位 PowerShell，读取 64 位进程路径。
    ${If} ${FileExists} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
      StrCpy $PowerShellPath "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    ${EndIf}
    Push $0
    Push $R0
    System::Call 'kernel32::GetCurrentProcessId() i.r0'
delepi_check:
    nsExec::Exec /TIMEOUT=20000 '"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "$PLUGINSDIR\stop-installed.ps1" -InstallDir "$INSTDIR\." -InstallerPid $0'
    Pop $R0
    ${If} $R0 != "0"
      ${If} $R0 == "10"
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "安装目录中仍有进程运行，请关闭后重试。$\r$\n$INSTDIR" /SD IDCANCEL IDRETRY delepi_check
      ${Else}
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "无法检查安装目录中的进程，请检查系统权限后重试。$\r$\n$INSTDIR" /SD IDCANCEL IDRETRY delepi_check
      ${EndIf}
      SetErrorLevel 1
      Quit
    ${EndIf}
    Pop $R0
    Pop $0
  ${EndIf}
!macroend

; 仅在“打开方式”中列出 Delepi，保留每种文件的默认应用。
!macro customInstall
  !insertmacro DelepiStartMenuIcon "$newStartMenuLink"
  !define DelepiAppKey "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"
  WriteRegStr SHELL_CONTEXT "${DelepiAppKey}" "FriendlyAppName" "Delepi"
  WriteRegStr SHELL_CONTEXT "${DelepiAppKey}\shell\open\command" "" '"$appExe" "%1"'
  !define DelepiType 'WriteRegStr SHELL_CONTEXT "${DelepiAppKey}\SupportedTypes"'
  ${DelepiType} ".txt" ""
  ${DelepiType} ".log" ""
  ${DelepiType} ".md" ""
  ${DelepiType} ".markdown" ""
  ${DelepiType} ".csv" ""
  ${DelepiType} ".tsv" ""
  ${DelepiType} ".diff" ""
  ${DelepiType} ".patch" ""
  ${DelepiType} ".html" ""
  ${DelepiType} ".htm" ""
  ${DelepiType} ".css" ""
  ${DelepiType} ".scss" ""
  ${DelepiType} ".vue" ""
  ${DelepiType} ".xml" ""
  ${DelepiType} ".xsd" ""
  ${DelepiType} ".svg" ""
  ${DelepiType} ".json" ""
  ${DelepiType} ".jsonc" ""
  ${DelepiType} ".toml" ""
  ${DelepiType} ".yaml" ""
  ${DelepiType} ".yml" ""
  ${DelepiType} ".js" ""
  ${DelepiType} ".jsx" ""
  ${DelepiType} ".cjs" ""
  ${DelepiType} ".cjsx" ""
  ${DelepiType} ".mjs" ""
  ${DelepiType} ".mjsx" ""
  ${DelepiType} ".ts" ""
  ${DelepiType} ".tsx" ""
  ${DelepiType} ".cts" ""
  ${DelepiType} ".ctsx" ""
  ${DelepiType} ".mts" ""
  ${DelepiType} ".mtsx" ""
  ${DelepiType} ".c" ""
  ${DelepiType} ".cc" ""
  ${DelepiType} ".cpp" ""
  ${DelepiType} ".cxx" ""
  ${DelepiType} ".cs" ""
  ${DelepiType} ".h" ""
  ${DelepiType} ".hpp" ""
  ${DelepiType} ".go" ""
  ${DelepiType} ".java" ""
  ${DelepiType} ".kt" ""
  ${DelepiType} ".php" ""
  ${DelepiType} ".py" ""
  ${DelepiType} ".rb" ""
  ${DelepiType} ".rs" ""
  ${DelepiType} ".swift" ""
  ${DelepiType} ".sh" ""
  ${DelepiType} ".bash" ""
  ${DelepiType} ".zsh" ""
  ${DelepiType} ".ps1" ""
  ${DelepiType} ".sql" ""
  ${DelepiType} ".docx" ""
  ${DelepiType} ".xlsx" ""
  ${DelepiType} ".pdf" ""
  ${DelepiType} ".png" ""
  ${DelepiType} ".jpg" ""
  ${DelepiType} ".jpeg" ""
  ${DelepiType} ".gif" ""
  ${DelepiType} ".bmp" ""
  ${DelepiType} ".webp" ""
  ${DelepiType} ".avif" ""
  ${DelepiType} ".mp4" ""
  ${DelepiType} ".webm" ""
  ${DelepiType} ".m4v" ""
  ${DelepiType} ".mov" ""
  ${DelepiType} ".ogv" ""
  !undef DelepiType
  !undef DelepiAppKey
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro customUnInstall
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"
!macroend
