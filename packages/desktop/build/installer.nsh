; PhoneBridge NSIS hooks
;
; The DirectShow virtual camera is shipped inside the installer
; (resources\vcam\PhoneBridgeCamera.dll) and registered here, so users never
; have to unzip a driver package or run regsvr32 manually.
;
; Note on the audio side: VB-CABLE is donationware and its licence explicitly
; forbids embedding it into another product's installation procedure
; ("It is not allowed to integrate the VB-CABLE package in another software
; installation procedure without Author agreement"). So the installer does NOT
; bundle it. Instead the app offers a one-click helper that downloads the
; unmodified official package from vb-audio.com and runs *its own* setup.

!include "LogicLib.nsh"

!macro customInstall
  DetailPrint "正在注册虚拟摄像头 (PhoneBridge Camera)..."
  ${If} ${FileExists} "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll"
    ExecWait '"$SYSDIR\regsvr32.exe" /s "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll" $0'
    ${If} $0 == 0
      DetailPrint "虚拟摄像头注册成功"
    ${Else}
      DetailPrint "虚拟摄像头注册返回 $0，可在应用内「连接自检」里重试"
    ${EndIf}
  ${Else}
    DetailPrint "未找到虚拟摄像头驱动，跳过注册"
  ${EndIf}
!macroend

!macro customUnInstall
  ; Unregister before the files disappear, otherwise the CLSID is left pointing
  ; at a missing DLL and 微信/Zoom show a broken camera entry.
  ${If} ${FileExists} "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll"
    DetailPrint "正在注销虚拟摄像头..."
    ExecWait '"$SYSDIR\regsvr32.exe" /s /u "$INSTDIR\resources\vcam\PhoneBridgeCamera.dll"'
  ${EndIf}
!macroend
