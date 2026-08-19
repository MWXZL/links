; Rename migration hook, introduced in 3.3.0.
;
; The product display name changed to "Links" in 3.3.0. Tauri's NSIS template
; keys install detection on PRODUCTNAME + MANUFACTURER, not on the bundle
; identifier, so without this hook an installer built under the new name treats
; an old-name install as unrelated: the machine ends up with two entries in
; Add/Remove Programs, two install directories, and old-name shortcuts still
; pointing at the stale executable.
;
; Old builds registered MANUFACTURER "Character Theater" with the previous
; (non-ASCII) product name. We enumerate the subkeys of the ASCII manufacturer
; key rather than hardcoding that product name, which keeps this file pure ASCII
; and also catches any other old-name variant.
;
; Application data is deliberately left alone. The silent uninstall below runs
; with the "delete application data" checkbox unchecked, and that checkbox only
; ever targets $APPDATA\<bundle id> / $LOCALAPPDATA\<bundle id>, which this app
; does not use - its data lives in CharacterTheater/data and must survive.

!include "LogicLib.nsh"

!define LINKS_LEGACY_MANUKEY "Software\Character Theater"
!define LINKS_UNINST_ROOT "Software\Microsoft\Windows\CurrentVersion\Uninstall"

!macro NSIS_HOOK_PREINSTALL
  Push $R0 ; loop guard
  Push $R1 ; enumerated subkey name == old product name
  Push $R2 ; old install directory
  Push $R3 ; scratch / uninstaller exit code

  StrCpy $R0 0

  links_legacy_loop:
    ; Bounded: each pass deletes the subkey it handled, so index 0 is always the
    ; next unhandled one. The guard only exists so a surprise cannot spin here.
    ${If} $R0 >= 8
      Goto links_legacy_done
    ${EndIf}
    IntOp $R0 $R0 + 1

    EnumRegKey $R1 SHCTX "${LINKS_LEGACY_MANUKEY}" 0
    ${If} $R1 == ""
      Goto links_legacy_done
    ${EndIf}

    ReadRegStr $R2 SHCTX "${LINKS_LEGACY_MANUKEY}\$R1" ""

    ; Never act on the directory we are installing into.
    ${If} $R2 != ""
    ${AndIf} $R2 != $INSTDIR
      ${If} ${FileExists} "$R2\uninstall.exe"
        DetailPrint "Removing previous installation at $R2"
        ; _?= makes ExecWait actually wait (no copy to temp) and must be last.
        ExecWait '"$R2\uninstall.exe" /S _?=$R2' $R3
        ; Because it ran in place, the uninstaller could not remove itself.
        Delete "$R2\uninstall.exe"
        ; Non-recursive on purpose: anything the user put there is not ours.
        RMDir "$R2"
      ${EndIf}
    ${EndIf}

    ; Drop the stale Add/Remove entry (a no-op once the uninstaller removed it,
    ; and the repair for a directory the user deleted by hand) plus the pointer
    ; key that the uninstaller keeps unless app data is deleted with it.
    DeleteRegKey SHCTX "${LINKS_UNINST_ROOT}\$R1"
    DeleteRegKey SHCTX "${LINKS_LEGACY_MANUKEY}\$R1"
    Goto links_legacy_loop

  links_legacy_done:
    DeleteRegKey /ifempty SHCTX "${LINKS_LEGACY_MANUKEY}"

  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend
