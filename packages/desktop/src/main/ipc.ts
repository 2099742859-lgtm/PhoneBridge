import { BrowserWindow, clipboard, ipcMain, shell } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import QRCode from 'qrcode';
import type { Account } from '@phonebridge/server';
import type { BridgeHandle } from '@phonebridge/server';
import type {
  AppInfo,
  DesktopSettings,
  DiagItem,
  DiagReport,
  PairCode,
  SessionInfo,
} from '../shared/api';
import { Settings } from './settings';

const run = promisify(execFile);

const VCAM_CLSID = '{7B1E9C2A-4D3F-4A6B-9E21-5C8D0F3A7B14}';
const VCAM_PORT = 8789;
const FIREWALL_RULE = 'PhoneBridge LAN';

interface Deps {
  handle: BridgeHandle;
  settings: Settings;
  appName: string;
  version: string;
  localAddress: string;
  emit: (event: { type: string; payload?: unknown }) => void;
}

/** Compares dot-separated versions; returns >0 when `a` is newer. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.\-]/).map((s) => Number.parseInt(s, 10) || 0);
  const pb = b.split(/[.\-]/).map((s) => Number.parseInt(s, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Runs a command elevated. Returns false when the user dismisses the UAC prompt
 * or the command itself fails (exit code is propagated via -PassThru).
 *
 * PowerShell's Start-Process joins -ArgumentList with spaces and does NOT
 * auto-quote elements, so an argument containing a space (like
 * `name=PhoneBridge LAN`) would silently split into two arguments. We join the
 * args into one pre-quoted string instead, and use `exit $p.ExitCode` so a
 * failing netsh no longer reports success.
 */
/** Single-quoted PowerShell literal. Doubling is the only escape PowerShell has. */
function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''").replace(/[\r\n]/g, ' ')}'`;
}

async function runElevated(file: string, args: string[]): Promise<boolean> {
  // Start-Process joins -ArgumentList with spaces and does NOT auto-quote
  // elements, so an argument containing a space has to arrive pre-quoted.
  // Embedded double quotes are escaped the way the Windows command-line parser
  // expects. Both values also go through psSingleQuote: a path such as
  // C:\Users\O'Brien\PhoneBridge would otherwise close the PowerShell literal
  // early and the remainder of the path would be parsed as code.
  const argString = args
    .map((a) => (a.includes(' ') || a.includes('"') ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(' ');
  const script = `$p = Start-Process -FilePath ${psSingleQuote(file)} -ArgumentList ${psSingleQuote(argString)} -Verb RunAs -Wait -PassThru; exit $p.ExitCode`;
  try {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Both architectures are shipped: DirectShow enumerates the 32-bit or 64-bit
 * registry view based on the bitness of the consuming process.
 */
function findVcamDlls(): { x64: string; x86: string } {
  const roots = [
    path.join(process.resourcesPath ?? '', 'vcam'),
    process.resourcesPath ?? '',
    path.join(process.cwd(), 'packages', 'vcam'),
    path.join(process.cwd(), 'vcam'),
  ];
  const pick = (name: string) => roots.map((dir) => path.join(dir, name)).find((p) => p && fs.existsSync(p)) ?? '';
  return { x64: pick('PhoneBridgeCamera.dll'), x86: pick('PhoneBridgeCamera32.dll') };
}

/**
 * VB-CABLE is donationware whose licence forbids bundling it into another
 * product's installer, so it cannot ship inside our setup. Downloading the
 * unmodified official package and letting *its* setup run keeps us on the right
 * side of that licence while still being one click for the user.
 */
const VBCABLE_URL = 'https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack45.zip';

async function installVbCable(): Promise<{ ok: boolean; message: string }> {
  if (process.platform !== 'win32') return { ok: false, message: '仅 Windows 支持虚拟声卡' };
  const dir = path.join(os.tmpdir(), `phonebridge-vbcable-${Date.now()}`);
  const zip = path.join(dir, 'vbcable.zip');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const res = await fetch(VBCABLE_URL, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 200_000) throw new Error('下载的文件不完整');
    fs.writeFileSync(zip, buf);
  } catch (err) {
    return {
      ok: false,
      message: `下载 VB-CABLE 失败：${(err as Error).message}。可手动到 vb-audio.com/Cable 下载安装。`,
    };
  }

  try {
    await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dir}' -Force`,
    ]);
  } catch (err) {
    return { ok: false, message: `解压驱动包失败：${(err as Error).message}` };
  }

  const setup = path.join(dir, 'VBCABLE_Setup_x64.exe');
  if (!fs.existsSync(setup)) return { ok: false, message: '驱动包里没有 VBCABLE_Setup_x64.exe' };

  const ok = await runElevated(setup, ['-i', '-h']);
  return ok
    ? { ok: true, message: '虚拟声卡已安装。重启电脑后会出现 CABLE Input / CABLE Output。' }
    : { ok: false, message: '安装被取消，或驱动安装失败' };
}

export function registerIpc(deps: Deps): void {
  const { handle, settings, version } = deps;
  const base = () => `http://127.0.0.1:${handle.port}`;

  const api = async <T>(path: string, init?: RequestInit & { token?: string }): Promise<T> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (init?.token) headers.Authorization = `Bearer ${init.token}`;
    const res = await fetch(`${base()}${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) } });
    const text = await res.text();
    let body: unknown = {};
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { message: text };
      }
    }
    if (!res.ok) throw new Error((body as { message?: string }).message ?? `HTTP ${res.status}`);
    return body as T;
  };

  /**
   * Returns a token that the hub actually accepts. The saved token is meant to
   * be long-lived, but it can stop working when the store's secret is
   * regenerated (fresh install / cleared data) or after the 30-day TTL — and
   * the old code handed that dead token to `/api/pair/code`, so the pairing code
   * silently failed with 401. Probe it first, and only re-mint when it is no
   * longer valid.
   */
  async function ensureSession(): Promise<string> {
    const existing = settings.getToken();
    if (existing) {
      try {
        await api('/api/me', { token: existing });
        return existing;
      } catch {
        settings.clearSession();
      }
    }
    const created = await api<{ token: string; account: Account }>('/api/auth/session', {
      method: 'POST',
      body: JSON.stringify({ name: '本机用户' }),
    });
    settings.setSession(created.token, created.account);
    deps.emit({ type: 'auth:changed', payload: created.account });
    return created.token;
  }

  ipcMain.handle('app:info', (): AppInfo => ({
    name: deps.appName,
    version: deps.version,
    platform: process.platform,
    port: handle.port,
    localAddress: deps.localAddress,
    addresses: handle.addresses,
    offline: true,
  }));

  /* -------------------------------- identity -------------------------------- */

  ipcMain.handle('auth:session', (): SessionInfo => ({
    token: settings.getToken(),
    account: settings.getAccount(),
  }));

  /**
   * PhoneBridge is offline-only, so "logging in" is just asking the local hub
   * for the machine-local account. This is idempotent and needs no network.
   */
  ipcMain.handle('auth:ensure', async (): Promise<SessionInfo> => {
    const token = await ensureSession();
    return { token, account: settings.getAccount() };
  });

  /* --------------------------------- pairing -------------------------------- */

  ipcMain.handle('pair:code', async (_e, hostOverride?: string): Promise<PairCode> => {
    let token = await ensureSession();
    let issued: { code: string; expiresAt: number; ttlMs: number; wsUrl: string; httpUrl: string };
    try {
      issued = await api('/api/pair/code', { token });
    } catch {
      // The hub may have rotated its secret between the probe and this call.
      // Drop the stale session and try exactly once more with a fresh token.
      settings.clearSession();
      token = await ensureSession();
      issued = await api('/api/pair/code', { token });
    }
    const res = issued;

    // The HTTP request above goes over loopback, so the URL the hub echoes back
    // is 127.0.0.1 — useless for a phone. Rebuild it from the real LAN address.
    const wanted = hostOverride || settings.get().pairHost;
    const host =
      (wanted && handle.addresses.some((a) => a.address === wanted) ? wanted : '') ||
      deps.localAddress;
    const httpUrl = `http://${host}:${handle.port}/`;
    const wsUrl = `ws://${host}:${handle.port}/ws`;
    // A `phonebridge://` QR is invisible to WeChat / the system camera, so the
    // code encodes a normal HTTP link. Any scanner opens it, the hub serves a
    // page that shows the code and hands off to the app.
    const qrPayload = `http://${host}:${handle.port}/pair?code=${res.code}&host=${host}%3A${handle.port}`;
    const qrDataUrl = await QRCode.toDataURL(qrPayload, {
      margin: 1,
      width: 320,
      color: { dark: '#000000', light: '#ffffff' },
    });
    if (wanted !== host) settings.set({ pairHost: host });
    return { ...res, httpUrl, wsUrl, qrDataUrl, qrPayload, host, port: handle.port };
  });

  /* --------------------------------- devices -------------------------------- */

  ipcMain.handle('devices:list', async () => {
    const token = await ensureSession();
    const res = await api<{ devices: unknown[] }>('/api/devices', { token });
    return res.devices;
  });

  ipcMain.handle('devices:revoke', async (_e, id: string) => {
    const token = await ensureSession();
    await api(`/api/devices/${id}`, { method: 'DELETE', token });
  });

  /* ---------------------------------- input --------------------------------- */

  ipcMain.handle('input:copy', (_e, text: string) => {
    clipboard.writeText(text);
  });

  /* -------------------------------- settings -------------------------------- */

  ipcMain.handle('settings:get', () => settings.get());
  ipcMain.handle('settings:set', (_e, patch: Partial<DesktopSettings>) => {
    // Whitelist real preference keys. `set()` spreads its argument straight
    // into the persisted object, so an unexpected key (token/account) would
    // overwrite the session stored next to the settings.
    const allowed: (keyof DesktopSettings)[] = [
      'pushSystemAudio',
      'minimizeToTray',
      'micBridge',
      'micSinkId',
      'virtualCam',
      'uiScale',
      'pairHost',
    ];
    const safe: Partial<DesktopSettings> = {};
    for (const key of allowed) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, key)) {
        (safe as Record<string, unknown>)[key] = (patch as Record<string, unknown>)[key];
      }
    }
    return settings.set(safe);
  });

  /* ------------------------------ diagnostics ------------------------------- */

  async function checkFirewall(): Promise<DiagItem> {
    if (process.platform !== 'win32') {
      return { id: 'firewall', title: '防火墙', level: 'info', detail: '非 Windows 平台，跳过检查' };
    }
    try {
      await run('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE}`]);
      return { id: 'firewall', title: '防火墙放行', level: 'ok', detail: `已存在规则「${FIREWALL_RULE}」` };
    } catch {
      return {
        id: 'firewall',
        title: '防火墙放行',
        level: 'warn',
        detail: `没有找到「${FIREWALL_RULE}」规则。Windows 默认会拦截入站连接，手机将无法连上电脑。点右侧按钮一键放行。`,
        fix: 'open-firewall',
      };
    }
  }

  async function checkVcam(): Promise<DiagItem> {
    if (process.platform !== 'win32') {
      return { id: 'vcam', title: '虚拟摄像头', level: 'info', detail: '仅 Windows 支持' };
    }
    const registered64 = await hasClsidRegistered('HKCR', VCAM_CLSID);
    const registered32 = await hasClsidRegistered('HKCR\\Wow6432Node', VCAM_CLSID);
    const dlls = findVcamDlls();
    const anyDll = dlls.x64 || dlls.x86;

    if (registered64 && registered32) {
      return {
        id: 'vcam',
        title: '虚拟摄像头',
        level: 'ok',
        detail: 'PhoneBridge Camera 已注册（64 位 + 32 位），微信 / Zoom / OBS / Firefox 可见',
      };
    }
    if (registered64 || registered32) {
      return {
        id: 'vcam',
        title: '虚拟摄像头',
        level: 'warn',
        detail: `只注册了${registered64 ? ' 64 位' : ' 32 位'}版本，${registered64 ? '32' : '64'} 位软件看不到。点右侧按钮补齐。`,
        fix: anyDll ? 'install-vcam' : undefined,
      };
    }
    return {
      id: 'vcam',
      title: '虚拟摄像头',
      level: anyDll ? 'warn' : 'fail',
      detail: anyDll
        ? '驱动文件在，但还没注册到系统。点右侧按钮注册（需要一次管理员授权）。'
        : '没有找到 PhoneBridgeCamera.dll。请重新运行安装包，或从 Release 重新下载 setup。',
      fix: anyDll ? 'install-vcam' : undefined,
    };
  }

  async function hasClsidRegistered(root: string, clsid: string): Promise<boolean> {
    try {
      await run('reg', ['query', `${root}\\CLSID\\${clsid}\\InprocServer32`, '/ve']);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Whether the built-in "相机" app can ever see a user-mode virtual camera.
   * It reads Frame Server / Media Foundation devices, and the API to register a
   * user-mode one (MFCreateVirtualCamera) needs Windows 11 build 22000+.
   */
  function checkCameraAppSupport(): DiagItem {
    if (process.platform !== 'win32') {
      return { id: 'camera-app', title: '系统「相机」应用', level: 'info', detail: '仅 Windows' };
    }
    const build = Number(os.release().split('.')[2] ?? 0);
    if (build >= 22000) {
      return {
        id: 'camera-app',
        title: '系统「相机」应用',
        level: 'info',
        detail: '当前系统是 Windows 11，但本版本尚未提供 Media Foundation 虚拟摄像头，所以「相机」应用里暂时看不到；请用微信 / Zoom / OBS。',
      };
    }
    return {
      id: 'camera-app',
      title: '系统「相机」应用',
      level: 'info',
      detail:
        'Windows 10 无法让用户态虚拟摄像头出现在「相机」应用和设置页——那需要 Media Foundation 虚拟摄像头，微软要求 Windows 11 build 22000+。' +
        '这不是驱动没装好。请用微信 / Zoom / OBS / Firefox 验证（它们走 DirectShow）。',
    };
  }

  async function checkVcamStream(): Promise<DiagItem> {
    try {
      const res = await fetch(`http://127.0.0.1:${VCAM_PORT}/health`, { signal: AbortSignal.timeout(1500) });
      const body = (await res.json()) as { frames?: number };
      const frames = body.frames ?? 0;
      return {
        id: 'vcam-stream',
        title: '虚拟摄像头帧流',
        level: frames > 0 ? 'ok' : 'warn',
        detail: frames > 0 ? `已推送 ${frames} 帧` : '帧服务在跑，但还没有帧。手机连上并出画面后才会开始推。',
      };
    } catch {
      return { id: 'vcam-stream', title: '虚拟摄像头帧流', level: 'fail', detail: `端口 ${VCAM_PORT} 没有响应` };
    }
  }

  async function checkHub(): Promise<DiagItem> {
    try {
      await api<{ ok: boolean }>('/api/health');
      return { id: 'hub', title: '中枢服务', level: 'ok', detail: `127.0.0.1:${handle.port} 正常` };
    } catch (err) {
      return { id: 'hub', title: '中枢服务', level: 'fail', detail: `无法访问: ${(err as Error).message}` };
    }
  }

  function checkAddresses(): DiagItem {
    const list = handle.addresses;
    const lan = list.filter((a) => a.kind === 'lan');
    if (!lan.length) {
      return {
        id: 'address',
        title: '局域网地址',
        level: 'fail',
        detail: '没有找到可用的局域网 IP。请确认电脑已连上 Wi-Fi 或有线网络。',
      };
    }
    const extra = list.filter((a) => a.kind !== 'lan');
    return {
      id: 'address',
      title: '局域网地址',
      level: 'ok',
      detail:
        `手机请连 ${lan[0].address}:${handle.port}` +
        (extra.length ? `（已忽略 ${extra.length} 个虚拟网卡：${extra.map((a) => a.iface).join('、')}）` : ''),
    };
  }

  ipcMain.handle('update:check', async (): Promise<{ available: boolean; version: string }> => {
    // Silent-fail by design: the app promises to work fully offline, so a
    // failed check (no network, GitHub blocked) must never surface an error.
    try {
      const res = await fetch('https://api.github.com/repos/2099742859-lgtm/PhoneBridge/releases/latest', {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PhoneBridge-Desktop' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return { available: false, version: version };
      const json = (await res.json()) as { tag_name?: string };
      const latest = String(json.tag_name ?? '').replace(/^v/, '');
      if (!latest) return { available: false, version: version };
      return { available: compareVersions(latest, version) > 0, version: latest };
    } catch {
      return { available: false, version: version };
    }
  });

  ipcMain.handle('diag:run', async (): Promise<DiagReport> => {
    const items: DiagItem[] = [];
    items.push(checkAddresses());
    items.push(await checkHub());
    items.push(await checkFirewall());
    items.push(await checkVcam());
    items.push(checkCameraAppSupport());
    items.push(await checkVcamStream());
    return { at: Date.now(), items };
  });

  ipcMain.handle('diag:fix', async (_e, kind: string): Promise<{ ok: boolean; message: string }> => {
    if (kind === 'open-firewall') {
      // TCP carries REST + WebSocket; UDP carries WebRTC media (audio/video
      // P2P). profile=any so public-network PCs are covered too.
      const addRule = (protocol: 'TCP' | 'UDP') =>
        runElevated('netsh', [
          'advfirewall',
          'firewall',
          'add',
          'rule',
          `name=${FIREWALL_RULE}`,
          'dir=in',
          'action=allow',
          `protocol=${protocol}`,
          `localport=${handle.port}`,
          'profile=any',
        ]);
      const tcpOk = await addRule('TCP');
      if (!tcpOk) return { ok: false, message: '需要管理员权限，你取消了授权' };
      await addRule('UDP');
      return { ok: true, message: `已放行 TCP/UDP ${handle.port}（含公用网络）` };
    }
    if (kind === 'install-vcam') {
      const dlls = findVcamDlls();
      if (!dlls.x64 && !dlls.x86) return { ok: false, message: '没有找到 PhoneBridgeCamera.dll' };
      const done: string[] = [];
      // 64-bit view first, then the 32-bit view through the WOW64 stub.
      if (dlls.x64 && (await runElevated('regsvr32', ['/s', dlls.x64]))) done.push('64 位');
      if (dlls.x86) {
        const wow = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'SysWOW64', 'regsvr32.exe');
        const exe = fs.existsSync(wow) ? wow : 'regsvr32';
        if (await runElevated(exe, ['/s', dlls.x86])) done.push('32 位');
      }
      return done.length
        ? { ok: true, message: `虚拟摄像头已注册（${done.join(' + ')}），重开微信/Zoom 即可看到 PhoneBridge Camera` }
        : { ok: false, message: '注册失败或取消了授权' };
    }
    if (kind === 'install-cable') {
      return installVbCable();
    }
    if (kind === 'open-cable') {
      await shell.openExternal('https://vb-audio.com/Cable/');
      return { ok: true, message: '已打开 VB-CABLE 下载页' };
    }
    if (kind === 'open-device-manager') {
      await run('cmd', ['/c', 'start', '', 'devmgmt.msc']).catch(() => undefined);
      return { ok: true, message: '已打开设备管理器' };
    }
    return { ok: false, message: `未知操作 ${kind}` };
  });

  /* ---------------------------------- shell --------------------------------- */

  ipcMain.handle('shell:open', (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return shell.openExternal(url);
    return undefined;
  });

  /* ---------------------------------- window -------------------------------- */

  const winOf = (e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => BrowserWindow.fromWebContents(e.sender);

  ipcMain.handle('window:setZoom', async (e, factor: number) => {
    const win = winOf(e);
    if (!win) return 1;
    const clamped = Math.min(2, Math.max(0.5, Number(factor) || 1));
    win.webContents.setZoomFactor(clamped);
    settings.set({ uiScale: clamped });
    return clamped;
  });

  ipcMain.handle('window:getZoom', (e) => winOf(e)?.webContents.getZoomFactor() ?? 1);

  ipcMain.on('window:minimize', (e) => winOf(e)?.minimize());
  ipcMain.on('window:hide', (e) => winOf(e)?.hide());
  ipcMain.on('window:alwaysOnTop', (e, flag: boolean) => winOf(e)?.setAlwaysOnTop(Boolean(flag)));
}
