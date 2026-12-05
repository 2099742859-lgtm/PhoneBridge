import { BrowserWindow, app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { preferredAddress, startBridge, type BridgeHandle } from '@phonebridge/server';
import { setupSystemAudioCapture } from './audio';
import { registerIpc } from './ipc';
import { Settings } from './settings';
import { createTray, destroyTray, setTrayStatus } from './tray';
import { createMainWindow, getMainWindow, showMainWindow } from './window';
import { VirtualCamServer } from './vcam';

const APP_NAME = 'PhoneBridge';

if (process.platform === 'win32') app.setAppUserModelId('com.phonebridge.desktop');

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
  void main();
}

let handle: BridgeHandle | null = null;

function resolvePublicDir(): string {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'public')]
    : [path.join(app.getAppPath(), 'public'), path.resolve(process.cwd(), 'public')];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      /* try next */
    }
  }
  return app.getPath('userData');
}

async function main(): Promise<void> {
  await app.whenReady();

  setupSystemAudioCapture();

  // The DirectShow filter polls this socket, so it has to be listening before
  // any consumer opens the camera.
  new VirtualCamServer().start();

  const settings = new Settings(app.getPath('userData'));

  try {
    handle = await startBridge({
      dataDir: app.getPath('userData'),
      port: Number(process.env.PHONEBRIDGE_PORT ?? 8787),
      publicDir: resolvePublicDir(),
      appName: APP_NAME,
      version: app.getVersion(),
      advertise: process.env.PHONEBRIDGE_MDNS !== '0',
      verbose: process.env.PHONEBRIDGE_VERBOSE === '1',
    });
  } catch (err) {
    console.error('Failed to start LAN hub', err);
    app.exit(1);
    return;
  }

  const emit = (event: { type: string; payload?: unknown }) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('hub:event', event);
    }
  };

  handle.hub.on('peer.joined', (peer: { role: string; name: string }) => {
    setTrayStatus(`${peer.role === 'phone' ? '手机' : '桌面'} ${peer.name} 已连接`);
    emit({ type: 'peer.joined', payload: peer });
  });
  handle.hub.on('peer.left', (peer: { role: string; name: string }) => {
    setTrayStatus('等待手机连接');
    emit({ type: 'peer.left', payload: peer });
  });

  // Prefer a real Wi-Fi / Ethernet NIC over WSL, Docker or VPN adapters —
  // otherwise the pairing QR code points at an address the phone cannot route.
  const best = preferredAddress();
  registerIpc({
    handle,
    settings,
    appName: APP_NAME,
    version: app.getVersion(),
    localAddress: best?.address ?? '127.0.0.1',
    emit,
  });

  createMainWindow();
  createTray({
    onShow: showMainWindow,
    onQuit: () => {
      (app as unknown as { isQuitting?: boolean }).isQuitting = true;
      app.quit();
    },
  });
  setTrayStatus('等待手机连接');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    else showMainWindow();
  });
}

app.on('window-all-closed', () => {
  // Stay resident in the tray so the phone keeps its connection.
  if (process.platform === 'darwin') return;
});

/**
 * Electron does not await an async `before-quit` handler — it quits as soon as
 * the handler returns, which left `handle.stop()` (and the `store.flushNow()`
 * at its end) racing the process exit. Pending device/token writes could be
 * lost, which looks like "pairing randomly disappeared" on the next launch.
 * So: hold the quit, run the shutdown, then exit explicitly.
 */
let shuttingDown = false;
app.on('before-quit', (event) => {
  (app as unknown as { isQuitting?: boolean }).isQuitting = true;
  if (shuttingDown) return;
  shuttingDown = true;
  event.preventDefault();
  destroyTray();
  void (async () => {
    try {
      await handle?.stop();
    } catch {
      /* the hub may already be down */
    }
    app.exit(0);
  })();
});

process.on('uncaughtException', (err) => {
  console.error('uncaught exception', err);
  const win = getMainWindow();
  win?.webContents.send('hub:event', { type: 'fatal', payload: String(err?.message ?? err) });
});
