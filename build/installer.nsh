# What differs from electron-builder's own installer, for updates that install themselves (src/main/update-install.ts). Only with --updated.

# Normally the old version is removed first and the new one unpacked after that, which takes a quarter of a minute without any program at all.
# People close Outlookout and then switch off the computer, so that is the worst moment for it. So the old files stay where they are until
# the new ones are unpacked, and are then replaced, which takes a second or two.
!macro customRemoveFiles
  # --updated comes with every new installation over an old one. --keep-shortcuts only if it goes into the same folder.
  ${if} ${isUpdated}
  ${andIf} ${isKeepShortcuts}
    # A program that is still running can't be written to. Then nothing is touched: the installer tries a few times and then leaves it.
    ClearErrors
    FileOpen $R1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" a
    ${if} ${Errors}
      SetErrorLevel 2
      Quit
    ${endIf}
    FileClose $R1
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

# Somebody opened Outlookout while it was being replaced. It made way and left a note, so it comes back now.
!macro customInstall
  ${if} ${isUpdated}
  ${andIf} ${Silent}
  ${andIfNot} ${isForceRun}
  ${andIf} ${FileExists} "$LOCALAPPDATA\Outlookout\Updates\open"
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
  ${endIf}
!macroend
