import { Menu, Tray, app, nativeImage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

let tray: Tray | null = null;

interface TrayDeps {
  onShow: () => void;
  onQuit: () => void;
}

export function createTray(deps: TrayDeps): Tray | null {
  const candidates = [path.join(__dirname, '../../assets/tray.png'), path.join(__dirname, '../../assets/icon.png')];
  const iconPath = candidates.find((p) => fs.existsSync(p));
  const image = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  if (image.isEmpty() && process.platform === 'linux') return null;

  try {
    tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 18, height: 18 }));
  } catch {
    return null;
  }

  const menu = Menu.buildFromTemplate([
    { label: '打开 PhoneBridge', click: deps.onShow },
    { type: 'separator' },
    { label: `版本 ${app.getVersion()}`, enabled: false },
    { label: '退出', click: deps.onQuit },
  ]);
  tray.setToolTip('PhoneBridge — 手机摄像头 / 扬声器 / 语音输入');
  tray.setContextMenu(menu);
  tray.on('double-click', deps.onShow);
  tray.on('click', deps.onShow);
  return tray;
}

export function setTrayStatus(text: string): void {
  tray?.setToolTip(`PhoneBridge — ${text}`);
}

export function destroyTray(): void {
  tray?.destroy();
  tray = null;
}
