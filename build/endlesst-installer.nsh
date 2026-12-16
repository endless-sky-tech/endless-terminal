# 在用户模式页面宏展开前接入安全读取，保留官方欢迎页。
!macro customWelcomePage
  !include "safe-per-user-mode.nsh"
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customUnWelcomePage
  !include "safe-per-user-mode.nsh"
  !insertmacro MUI_UNPAGE_WELCOME
!macroend
