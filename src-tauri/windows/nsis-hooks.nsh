!macro NSIS_HOOK_PREINSTALL
  ; Terminate any running hypercomctl process so upgrades can replace the sidecar binary cleanly.
  nsExec::Exec 'taskkill /F /IM hypercomctl.exe'
  Pop $0
  Sleep 300
!macroend

!macro NSIS_HOOK_POSTINSTALL
  nsExec::ExecToLog '"$INSTDIR\hypercomctl.exe" _install-env add "$INSTDIR"'
  Pop $0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::ExecToLog '"$INSTDIR\hypercomctl.exe" _install-env remove "$INSTDIR"'
  Pop $0
  nsExec::Exec 'taskkill /F /IM hypercomctl.exe'
  Pop $0
  Sleep 300
!macroend
