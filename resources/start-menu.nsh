!include "Win\COM.nsh"
!define /ifndef STGM_READWRITE 2

; 仅更新本次安装已有的开始菜单快捷方式，保留参数、AppUserModelID 和自定义图标。
!macro DelepiStartMenuIcon link
  ${If} ${FileExists} "${link}"
  ${AndIf} ${FileExists} "$INSTDIR\resources\delepi.ico"
    System::Store "s"
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLinkW} r0 ""
    ${If} $0 P<> 0
      ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
      ${If} $1 P<> 0
        ${IPersistFile::Load} $1 '("${link}",${STGM_READWRITE}).r2'
        ${If} $2 = 0
          ${IShellLink::GetPath} $0 '(.r3,${NSIS_MAX_STRLEN},0,0).r2'
          ${If} $2 = 0
          ${AndIf} $3 == "$INSTDIR\Delepi.exe"
            ${IShellLink::GetIconLocation} $0 '(.r4,${NSIS_MAX_STRLEN},.r5).r2'
            ${If} $4 == ""
            ${OrIf} $4 == "$3"
            ${OrIf} $4 == "$INSTDIR\resources\delepi.ico"
              ${IShellLink::SetIconLocation} $0 '("$INSTDIR\resources\delepi.ico",0).r2'
              ${If} $2 = 0
                ${IPersistFile::Save} $1 '("${link}",1).r2'
              ${EndIf}
              ; SHCNE_UPDATEITEM / SHCNF_PATHW
              System::Call 'shell32::SHChangeNotify(i 0x2000, i 5, w "$INSTDIR\resources\delepi.ico", p 0)'
              System::Call 'shell32::SHChangeNotify(i 0x2000, i 5, w "${link}", p 0)'
            ${EndIf}
          ${EndIf}
        ${EndIf}
        ${IUnknown::Release} $1 ""
      ${EndIf}
      ${IUnknown::Release} $0 ""
    ${EndIf}
    System::Store "l"
  ${EndIf}
!macroend
