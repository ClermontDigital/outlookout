# In the place of electron-builder's extractUsing7za (extractAppPackage.nsh). That one unpacks to a temporary folder and copies whatever came out
# over the program that is there, also when the disk was full halfway. So here it is counted first. The copying is as it was.
!macro extractUsing7za FILE
  Push $OUTDIR
  CreateDirectory "$PLUGINSDIR\7z-out"
  SetOutPath "$PLUGINSDIR\7z-out"
  Nsis7z::Extract "${FILE}"
  Pop $R0
  SetOutPath $R0

  # How much there should be, in KB and rounded up. electron-builder writes that down when it makes the archive.
  StrCpy $R2 1
  !ifdef APP_64
    StrCpy $R2 "${APP_64_UNPACKED_SIZE}"
  !endif
  !ifdef APP_ARM64
    ${if} $packageArch == "ARM64"
      StrCpy $R2 "${APP_ARM64_UNPACKED_SIZE}"
    ${endIf}
  !endif
  StrCpy $R1 0
  CountUnpacked:
    ${GetSize} "$PLUGINSDIR\7z-out" "/S=0K" $R3 $R4 $R5
    IntOp $R3 $R3 + 1
    ${if} $R3 < $R2
      # A file that is being looked at by something else counts as empty for that moment.
      IntOp $R1 $R1 + 1
      ${if} $R1 < 5
        Sleep 1000
        Goto CountUnpacked
      ${endIf}
      MessageBox MB_OK|MB_ICONEXCLAMATION "${PRODUCT_NAME} couldn${U+2019}t be unpacked completely. Please make room for about 1.5 GB on this computer and run this again." /SD IDOK
      !insertmacro giveUp
    ${endIf}

  StrCpy $R1 0
  ClearErrors
  LoopExtract7za:
    IntOp $R1 $R1 + 1
    CopyFiles /SILENT "$PLUGINSDIR\7z-out\*" $OUTDIR
    IfErrors 0 DoneExtract7za
    DetailPrint `Can't modify "${PRODUCT_NAME}"'s files.`
    ${if} $R1 < 5
      Goto RetryExtract7za
    ${else}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDRETRY IDCANCEL AbortExtract7za
    ${endIf}
    RMDir /r "$PLUGINSDIR\7z-out"
    Nsis7z::Extract "${FILE}"
    Goto DoneExtract7za
  AbortExtract7za:
    Quit
  RetryExtract7za:
    Sleep 1000
    Goto LoopExtract7za
  DoneExtract7za:
!macroend
