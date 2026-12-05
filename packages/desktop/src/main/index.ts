import { BrowserWindow, app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { localAddresses, startBridge, type BridgeHandle } from '@phonebridge/server';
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

function readGithubClientId(): string {
  const fromEnv = process.env.PHONEBRIDGE_GITHUB_CLIENT_ID;
  if (fromEnv) return fromEnv.trim();
  for (const candidate of [
    path.join(__dirname, '../../assets/github-client-id.txt'),
    path.join(process.resourcesPath ?? '', 'github-client-id.txt'),
  ]) {
    try {
      if (candidate && fs.existsSync(candidate)) return fs.readFileSync(candidate, 'utf8').trim();
    } catch {
      /* ignore */
    }
  }
  return '';
}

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
  const githubClientId = readGithubClientId();

  try {
    handle = await startBridge({
      dataDir: app.getPath('userData'),
      port: Number(process.env.PHONEBRIDGE_PORT ?? 8787),
      githubClientId,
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

  const addresses = localAddresses();
  registerIpc({
    handle,
    settings,
    appName: APP_NAME,
    version: app.getVersion(),
    localAddress: addresses[0]?.address ?? '127.0.0.1',
    oauthConfigured: Boolean(githubClientId),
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

app.on('before-quit', async () => {
  (app as unknown as { isQuitting?: boolean }).isQuitting = true;
  destroyTray();
  try {
    await handle?.stop();
  } catch {
    /* ignore */
  }
});

process.on('uncaughtException', (err) => {
  console.error('uncaught exception', err);
  const win = getMainWindow();
  win?.webContents.send('hub:event', { type: 'fatal', payload: String(err?.message ?? err) });
});
