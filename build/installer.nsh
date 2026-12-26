; Removes the address types that the user has assigned to the application, unless another program has taken them over since.
!macro removeScheme SCHEME
  ReadRegStr $0 HKCU "Software\Classes\${SCHEME}\shell\open\command" ""
  StrCpy $1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  StrLen $2 $1
  StrCpy $3 $0 $2 1 ; without the leading quotation mark
  ${If} $3 == $1
    DeleteRegKey HKCU "Software\Classes\${SCHEME}"
  ${EndIf}
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    !insertmacro removeScheme "x-uploadduck-action"
    !insertmacro removeScheme "ftp"
    !insertmacro removeScheme "ftps"
    !insertmacro removeScheme "sftp"
    !insertmacro removeScheme "dav"
    !insertmacro removeScheme "davs"
    !insertmacro removeScheme "s3"
  ${EndIf}
!macroend
