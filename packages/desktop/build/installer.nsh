; PhoneBridge NSIS hooks
;
; The DirectShow virtual camera ships inside the installer and is registered
; here, so users never unzip a driver package or touch the registry by hand.
;
; Two DLLs are shipped because DirectShow enumerates the 32-bit or 64-bit
; registry view depending on the bitness of the *consuming* process. Both use the
; same CLSID but land in different views, so 32-bit apps (older WeChat, some
; capture tools) see the camera too.
;
; Note on the audio side: VB-CABLE is donationware and its licence forbids
; embedding it into another product's installation procedure, so it is NOT
; bundled. The app offers a one-click helper that downloads the unmodified
; official package and runs its own setup.

!include "LogicLib.nsh"
!include "x64.nsh"

!macro RegisterVcam
  ${If} ${RunningX64}
    ; A 32-bit installer sees System32 redirected to SysWOW64, so use Sysnative
    ; to reach the real 64-bit regsvr32 when it is available.
    ${If} ${FileExists} "$WINDIR\Sysnative\regsvr32.exe"
      ExecWait '"$WINDIR\Sysnative\regsvr32.exe" /s "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll" $0'
    ${Else}
      ExecWait '"$WINDIR\System32\regsvr32.exe" /s "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll" $0'
    ${EndIf}
    ${If} $0 == 0
      DetailPrint "虚拟摄像头 (64 位) 注册成功"
    ${Else}
      DetailPrint "虚拟摄像头 (64 位) 注册返回 $0，可在应用内「连接自检」重试"
    ${EndIf}

    ${If} ${FileExists} "$INSTDIR\resources\vcam\PhoneBridgeCamera32.dll"
      ExecWait '"$WINDIR\SysWOW64\regsvr32.exe" /s "$INSTDIR\resources\vcam\PhoneBridgeCamera32.dll" $0'
      ${If} $0 == 0
        DetailPrint "虚拟摄像头 (32 位) 注册成功"
      ${Else}
        DetailPrint "虚拟摄像头 (32 位) 注册返回 $0"
      ${EndIf}
    ${EndIf}
  ${Else}
    ExecWait '"$SYSDIR\regsvr32.exe" /s "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll" $0'
  ${EndIf}
!macroend

!macro UnregisterVcam
  ; Unregister before the files disappear, otherwise the CLSID keeps pointing at
  ; a missing DLL and 微信/Zoom show a broken camera entry.
  ${If} ${RunningX64}
    ${If} ${FileExists} "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll"
      ${If} ${FileExists} "$WINDIR\Sysnative\regsvr32.exe"
        ExecWait '"$WINDIR\Sysnative\regsvr32.exe" /s /u "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll"'
      ${Else}
        ExecWait '"$WINDIR\System32\regsvr32.exe" /s /u "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll"'
      ${EndIf}
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\resources\vcam\PhoneBridgeCamera32.dll"
      ExecWait '"$WINDIR\SysWOW64\regsvr32.exe" /s /u "$INSTDIR\resources\vcam\PhoneBridgeCamera32.dll"'
    ${EndIf}
  ${Else}
    ExecWait '"$SYSDIR\regsvr32.exe" /s /u "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll"'
  ${EndIf}
!macroend

!macro customInstall
  DetailPrint "正在注册虚拟摄像头 (PhoneBridge Camera)..."
  ${If} ${FileExists} "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll"
    !insertmacro RegisterVcam
  ${Else}
    DetailPrint "未找到虚拟摄像头驱动，跳过注册"
  ${EndIf}
!macroend

!macro customUnInstall
  DetailPrint "正在注销虚拟摄像头..."
  !insertmacro UnregisterVcam
!macroend
