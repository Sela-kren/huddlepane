; AgentDeck NSIS installer hooks (see bundle.windows.nsis.installerHooks).
;
; The session host (`agentdeck.exe --host`) keeps running after the window
; closes, and keeps the installed exe locked. Before Setup replaces the exe
; (upgrade) or removes it (uninstall), ask the installed exe to stop its
; host. This ends every running session: the shells and agents in them are
; closed. Anything still running afterwards (an open window, or a host
; started with a custom AGENTDECK_HOME) is caught by the standard
; "AgentDeck is running" check that runs right after these hooks.
;
; Data in %USERPROFILE%\.agentdeck is never touched.

!macro AGENTDECK_STOP_HOST
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    nsExec::Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --host-running'
    Pop $0
    ${If} $0 == "0"
      ${IfNot} ${Silent}
      ${AndIf} $PassiveMode != 1
        ${If} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "AgentDeck sessions are still running in the background. Setup has to stop them to continue, which closes the shells and agents running in them.$\n$\nClick OK to stop them, or Cancel to quit Setup." IDCANCEL`
          Abort
        ${EndIf}
      ${EndIf}
      DetailPrint "Stopping the AgentDeck session host..."
      nsExec::Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --stop-host'
      Pop $0
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro AGENTDECK_STOP_HOST
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro AGENTDECK_STOP_HOST
!macroend
