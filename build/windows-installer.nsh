!ifndef BUILD_UNINSTALLER
!include "WordFunc.nsh"
; Use the product's display casing only for new folders. Keep the executable,
; uninstaller and registry identity used by existing versions.
!define /redef APP_FILENAME "${PRODUCT_NAME}"

Var rockerPath
Var rockerScope
Var rockerInstalled
Var rockerAction
Var rockerPayload

!macro rockerText dest en zh
  ${If} $LANGUAGE = 2052
    StrCpy ${dest} "${zh}"
  ${Else}
    StrCpy ${dest} "${en}"
  ${EndIf}
!macroend

!macro rockerStop code en zh
  !insertmacro rockerText $R8 "${en}" "${zh}"
  MessageBox MB_OK|MB_ICONSTOP "$R8" /SD IDOK
  SetErrorLevel ${code}
  Quit
!macroend

; Reject unknown version formats. WordFunc's dotted comparator alone treats
; prerelease suffixes as numbers and cannot distinguish RCs from stable.
!macro rockerVersion input core rc
  ${WordFind} "${input}" "-rc." "+1" ${core}
  ${WordFind} "${core}" "." "+1" $0
  ${WordFind} "${core}" "." "+2" $1
  ${WordFind} "${core}" "." "+3" $2
  IntOp $0 $0 + 0
  IntOp $1 $1 + 0
  IntOp $2 $2 + 0
  StrCmp "${core}" "$0.$1.$2" 0 rockerInvalid
  ${If} $0 < 0
  ${OrIf} $1 < 0
  ${OrIf} $2 < 0
    Goto rockerInvalid
  ${EndIf}
  StrCpy ${rc} 0
  ${If} "${input}" != "${core}"
    ${WordFind} "${input}" "-rc." "+2" ${rc}
    IntOp ${rc} ${rc} + 0
    ${If} ${rc} <= 0
      Goto rockerInvalid
    ${EndIf}
    StrCmpS "${input}" "${core}-rc.${rc}" 0 rockerInvalid
  ${EndIf}
!macroend

; Read both hives directly. initMultiUser also consumes command-line scope
; flags, so its hasPer* flags alone cannot identify a previous installation.
!macro rockerRead root scope flag
  ReadRegStr $0 ${root} "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ReadRegStr $1 ${root} "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  ReadRegStr $2 ${root} "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  ${If} $0 != ""
  ${OrIf} $1 != ""
  ${OrIf} $2 != ""
    ${If} $rockerPath != ""
    ${OrIf} $0 == ""
    ${OrIf} $1 == ""
    ${OrIf} $2 != '"$0\${UNINSTALL_FILENAME}" /${flag}'
      Goto rockerInvalid
    ${EndIf}
    StrCpy $rockerPath $0
    StrCpy $rockerInstalled $1
    StrCpy $rockerScope "${scope}"
  ${EndIf}
!macroend

!macro customInit
  !ifdef APP_ARM64
    !ifndef APP_64
      ${IfNot} ${IsNativeARM64}
        !insertmacro rockerStop 1633 "This installer requires Windows ARM64. Use the x64 package on x64 Windows." "此安装包仅适用于 Windows ARM64。请在 x64 系统上使用 x64 安装包。"
      ${EndIf}
    !endif
  !endif
  !insertmacro rockerRead HKCU CurrentUser currentuser
  !insertmacro rockerRead HKLM all allusers
  ${If} $rockerPath != ""
    ${If} $installMode != $rockerScope
    ${OrIf} $INSTDIR != $rockerPath
      Goto rockerInvalid
    ${EndIf}
    ${If} ${isForAllUsers}
    ${AndIf} $rockerScope != "all"
      Goto rockerInvalid
    ${EndIf}
    ${If} ${isForCurrentUser}
    ${AndIf} $rockerScope != "CurrentUser"
      Goto rockerInvalid
    ${EndIf}
    ${GetRoot} "$rockerPath" $0
    GetFullPathName $1 "$rockerPath"
    ${If} $0 == ""
    ${OrIf} $1 != $rockerPath
    ${OrIf} $rockerPath == "$0\"
    ${OrIf} $rockerPath == "$0"
      Goto rockerInvalid
    ${EndIf}
    Call RockerCheckLocation
    Call RockerCheckPayload
    !insertmacro rockerVersion "$rockerInstalled" $3 $4
    !insertmacro rockerVersion "${VERSION}" $5 $6
    ${VersionCompare} "$3" "$5" $7
    ${If} $7 == 0
      ${If} $4 == $6
        ${If} $rockerPayload == 1
          !insertmacro rockerText $R8 "Rocker ${VERSION} is already installed. No changes were made." "已安装相同版本的 Rocker ${VERSION}，无需再次安装。"
          MessageBox MB_OK|MB_ICONINFORMATION "$R8$\r$\n$rockerPath" /SD IDOK
          !insertmacro quitSuccess
        ${EndIf}
      ${ElseIf} $4 == 0
        StrCpy $7 1
      ${ElseIf} $6 != 0
      ${AndIf} $4 > $6
        StrCpy $7 1
      ${EndIf}
    ${EndIf}
    ${If} $7 == 1
      !insertmacro rockerStop 1638 "A newer version of Rocker is already installed ($rockerInstalled)." "已安装更高版本的 Rocker ($rockerInstalled)，无法降级。"
    ${EndIf}
    ${If} $rockerPayload == 1
      !insertmacro rockerText $rockerAction "Update" "更新"
    ${Else}
      !insertmacro rockerText $rockerAction "Repair" "修复"
    ${EndIf}
  ${ElseIf} ${Silent}
    ; The per-machine silent path reapplies /D after .onInit. Do not let
    ; a parent directory become the recursive uninstaller target.
    ${GetFileName} "$INSTDIR" $0
    ${If} $0 != "${APP_FILENAME}"
      Goto rockerInvalid
    ${EndIf}
  ${EndIf}
  ClearErrors
  Goto rockerReady
  rockerInvalid:
    !insertmacro rockerStop 1603 "Conflicting or incomplete Rocker installation records. Check Installed apps and use the original scope and location." "安装记录冲突或不完整，请检查 Windows 已安装的应用，沿用原安装范围和目录。"
  rockerReady:
!macroend

!macro customInstallMode
  ${If} $rockerScope == "all"
    StrCpy $isForceMachineInstall "1"
  ${ElseIf} $rockerScope == "CurrentUser"
    StrCpy $isForceCurrentInstall "1"
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  !define MUI_PAGE_CUSTOMFUNCTION_PRE RockerDirectoryPre
  !insertmacro MUI_PAGE_DIRECTORY
  Page custom RockerConfirm
  !define MUI_PAGE_CUSTOMFUNCTION_PRE RockerInstallPre
!macroend

!macro customHeader
  Function RockerCheckLocation
    retryLocation:
    ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ReadRegStr $1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
    ${If} $0 != $rockerPath
    ${OrIf} $1 != $rockerInstalled
      !insertmacro rockerStop 1603 "Installation records changed. Restart setup." "安装记录已更改，请重新启动安装程序。"
    ${EndIf}
    ${IfNot} ${FileExists} "$rockerPath\${UNINSTALL_FILENAME}"
      !insertmacro rockerText $R8 "Cannot access the original installation. Check the drive and folder: $rockerPath" "无法访问原安装位置，请检查磁盘和目录：$rockerPath"
      MessageBox MB_RETRYCANCEL|MB_ICONSTOP "$R8" /SD IDCANCEL IDRETRY retryLocation
      SetErrorLevel 1603
      Quit
    ${EndIf}
  FunctionEnd

  Function RockerDirectoryPre
    ${If} $rockerPath != ""
      Abort
    ${EndIf}
    ; The stock ARM64-only template falls back to the x86 Program Files.
    !ifdef APP_ARM64
      ${If} $installMode == "all"
      ${AndIf} $INSTDIR == "$PROGRAMFILES\${APP_FILENAME}"
        StrCpy $INSTDIR "$PROGRAMFILES64\${APP_FILENAME}"
      ${EndIf}
    !endif
  FunctionEnd

  Function RockerConfirm
    ${If} $rockerPath == ""
      Abort
    ${EndIf}
    !insertmacro rockerText $0 "Keep the existing installation location and scope." "沿用原安装位置和安装范围。"
    !insertmacro MUI_HEADER_TEXT "$rockerAction Rocker" "$0"
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      SetErrorLevel 1603
      Quit
    ${EndIf}
    ${If} $rockerScope == "all"
      !insertmacro rockerText $1 "All users" "所有用户"
    ${Else}
      !insertmacro rockerText $1 "Current user" "仅当前用户"
    ${EndIf}
    !insertmacro rockerText $2 "Rocker $rockerInstalled to ${VERSION}" "Rocker $rockerInstalled 至 ${VERSION}"
    ${If} $rockerInstalled == "${VERSION}"
      StrCpy $2 "Rocker ${VERSION}"
    ${EndIf}
    ${NSD_CreateLabel} 0 10u 100% 20u "$2"
    Pop $0
    ${NSD_CreateLabel} 0 34u 100% 18u "$1"
    Pop $0
    ${NSD_CreateLabel} 0 54u 100% 70u "$rockerPath"
    Pop $0
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$rockerAction"
    GetDlgItem $0 $HWNDPARENT 3
    ShowWindow $0 ${SW_HIDE}
    nsDialogs::Show
  FunctionEnd

  Function RockerInstallPre
    ${If} $rockerPath != ""
      Call RockerCheckLocation
      StrCpy $INSTDIR $rockerPath
    ${Else}
      ; Never let the uninstaller own an entire parent directory.
      ${GetFileName} "$INSTDIR" $0
      ${If} $0 != "${APP_FILENAME}"
        StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
      ${EndIf}
    ${EndIf}
  FunctionEnd

  Function RockerCheckPayload
    StrCpy $rockerPayload 0
    !insertmacro rockerRequireFile "${APP_EXECUTABLE_FILENAME}"
    !insertmacro rockerRequireFile "resources\app.asar"
    StrCpy $rockerPayload 1
  FunctionEnd

  Function RockerVerifyPayload
    Call RockerCheckPayload
    ${If} $rockerPayload != 1
      !insertmacro rockerStop 1603 "Installation incomplete. Check free space, permissions and security software: $INSTDIR" "安装未完成，请检查磁盘空间、写入权限和安全软件隔离记录：$INSTDIR"
    ${EndIf}
  FunctionEnd
!macroend

!macro rockerRequireFile relative
  ClearErrors
  StrCpy $1 0
  FileOpen $0 "$INSTDIR\${relative}" r
  ${If} ${Errors}
    Return
  ${EndIf}
  FileSeek $0 0 END $1
  FileClose $0
  ${If} $1 <= 0
    Return
  ${EndIf}
!macroend

; electron-builder invokes these immediately after decompression, before
; writing the uninstaller, registry values or shortcuts.
!macro customFiles_x64
  Call RockerVerifyPayload
!macroend
!macro customFiles_arm64
  Call RockerVerifyPayload
!macroend
!endif
