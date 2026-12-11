; HuddlePane NSIS installer hooks (see bundle.windows.nsis.installerHooks).
;
; The session host (`agentdeck.exe --host`) keeps running after the window
; closes, and keeps the installed exe locked. Before Setup replaces the exe
; (upgrade) or removes it (uninstall), ask the installed exe to stop its
; host. This ends every running session: the shells and agents in them are
; closed.
;
; Which host: the installed exe inherits Setup's environment, so it looks in
; $AGENTDECK_HOME when that variable is set (for example as a user
; environment variable, the same way the app sees it) and in
; %USERPROFILE%\.agentdeck otherwise. A host that belongs to another data
; folder is left alone here.
;
; Anything from the installed exe that is still running afterwards (an open
; window, or a host with another data folder) is caught by the standard
; "HuddlePane is running" check that runs right after these hooks. That check
; uses the Windows Restart Manager on "$INSTDIR\agentdeck.exe" only, so
; copies of agentdeck.exe started from any other path are never affected.
;
; Data in %USERPROFILE%\.agentdeck (or $AGENTDECK_HOME) is never touched.

!macro AGENTDECK_STOP_HOST
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    nsExec::Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --host-running'
    Pop $0
    ${If} $0 == "0"
      ${IfNot} ${Silent}
      ${AndIf} $PassiveMode != 1
        ${If} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "HuddlePane sessions are still running in the background. Setup has to stop them to continue, which closes the shells and agents running in them.$\n$\nClick OK to stop them, or Cancel to quit Setup." IDCANCEL`
          Abort
        ${EndIf}
      ${EndIf}
      DetailPrint "Stopping the HuddlePane session host..."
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
