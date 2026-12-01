; Папка telegram-bot лежит внутри папки программы. При обновлении установщик стирает папку программы,
; поэтому перед удалением старой версии копируем telegram-bot во временное место и возвращаем после установки.
!macro customInit
  RMDir /r "$TEMP\vc-telegram-bot-backup"
  ${If} ${FileExists} "$INSTDIR\telegram-bot\*.*"
    CreateDirectory "$TEMP\vc-telegram-bot-backup"
    CopyFiles /SILENT "$INSTDIR\telegram-bot\*.*" "$TEMP\vc-telegram-bot-backup"
  ${EndIf}
!macroend

!macro customInstall
  ${If} ${FileExists} "$TEMP\vc-telegram-bot-backup\*.*"
    CreateDirectory "$INSTDIR\telegram-bot"
    CopyFiles /SILENT "$TEMP\vc-telegram-bot-backup\*.*" "$INSTDIR\telegram-bot"
    RMDir /r "$TEMP\vc-telegram-bot-backup"
  ${EndIf}
!macroend
