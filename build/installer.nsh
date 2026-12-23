# What differs from electron-builder's own installer, mostly for updates that install themselves (src/main/update-install.ts).
#
# customRemoveFiles runs from the uninstaller of the version that is there already, everything else from the installer of the new one. So what a
# version has in there only counts once that version is replaced itself.
!define UPDATES "$LOCALAPPDATA\Outlookout\Updates"

# Normally the old version is removed first and the new one unpacked after that, which takes a quarter of a minute without any program at all.
# People close Outlookout and then switch off the computer, so that is the worst moment for it. So the old files stay where they are until
# the new ones are unpacked, and are then replaced, which takes a second or two.
!macro customRemoveFiles
  # --updated comes with every new installation over an old one. --keep-shortcuts only if it goes into the same folder.
  ${if} ${isUpdated}
  ${andIf} ${isKeepShortcuts}
    # What is in use can't be written to. Then nothing is touched: the installer tries a few times and then leaves it.
    ClearErrors
    FileOpen $R1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" a
    FileOpen $R2 "$INSTDIR\resources\app.asar" a
    ${if} ${Errors}
      SetErrorLevel 2
      Quit
    ${endIf}
    FileClose $R1
    FileClose $R2
    # The rest would only take Outlookout off Windows' list of apps until the installer has put it back, and it might never get that far.
    !insertmacro quitSuccess
  ${else}
    # From here on as in electron-builder's uninstaller.nsh.
    ${if} ${isUpdated}
      CreateDirectory "$PLUGINSDIR\old-install"
      Push ""
      Call un.atomicRMDir
      Pop $R0
      ${if} $R0 != 0
        DetailPrint "File is busy, aborting: $R0"
        Push ""
        Call un.restoreFiles
        Pop $R0
        Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
      ${endIf}
    ${endIf}
    SetOutPath $TEMP
    RMDir /r $INSTDIR
  ${endIf}
!macroend

# Nothing has been replaced yet, so the version that is there goes on: at once, if somebody is waiting for it.
!macro giveUp
  ${if} ${isUpdated}
  ${andIf} ${Silent}
    Delete "${UPDATES}\installer.pid"
    ${if} ${isForceRun}
    ${orIf} ${FileExists} "${UPDATES}\open"
      ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" "--updated"
    ${endIf}
  ${endIf}
  SetErrorLevel 2
  Quit
!macroend

# How the uninstaller of the old version got on. As in electron-builder's installUtil.nsh, but its message would wait for an answer unseen when
# nobody is meant to notice the update, and Outlookout with it.
!macro customUnInstallCheck
  ${if} ${Errors}
    DetailPrint "Uninstall was not successful. Not able to launch uninstaller!"
    Return
  ${endIf}
  ${if} $R0 != 0
    ${if} ${isUpdated}
    ${andIf} ${Silent}
      FileOpen $R1 "${UPDATES}\outcome" w
      FileWrite $R1 "busy"
      FileClose $R1
      !insertmacro giveUp
    ${endIf}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
    DetailPrint "Uninstall was not successful. Uninstaller error code: $R0."
    SetErrorLevel 2
    Quit
  ${endIf}
!macroend

# There is no place of its own for a change to the unpacking. This is the last one before it, and does what would happen without it as well.
!macro customHeader
  !include "getProcessInfo.nsh"
  Var pid
!macroend
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    !macroundef extractUsing7za
    !include "unpack.nsh"
  !endif
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

# All files are in place, so nobody has to make way any more. Somebody who did while it was going on left a note, and gets the new version now.
!macro customInstall
  ${if} ${isUpdated}
  ${andIf} ${Silent}
    Delete "${UPDATES}\installer.pid"
    ${ifNot} ${isForceRun}
    ${andIf} ${FileExists} "${UPDATES}\open"
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
    ${endIf}
  ${endIf}
!macroend
