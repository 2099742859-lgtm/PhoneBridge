import { BrowserWindow, clipboard, ipcMain, shell } from 'electron';
import QRCode from 'qrcode';
import type { Account } from '@phonebridge/server';
import type { BridgeHandle } from '@phonebridge/server';
import type { AppInfo, DeviceFlowPoll, DeviceFlowStart, PairCode, SessionInfo } from '../shared/api';
import { Settings } from './settings';
import { typeText } from './input-injector';

interface Deps {
  handle: BridgeHandle;
  settings: Settings;
  appName: string;
  version: string;
  localAddress: string;
  oauthConfigured: boolean;
  emit: (event: { type: string; payload?: unknown }) => void;
}

export function registerIpc(deps: Deps): void {
  const { handle, settings } = deps;
  const base = () => `http://127.0.0.1:${handle.port}`;

  const api = async <T>(path: string, init?: RequestInit & { token?: string }): Promise<T> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (init?.token) headers.Authorization = `Bearer ${init.token}`;
    const res = await fetch(`${base()}${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) } });
    const text = await res.text();
    const body = text ? JSON.parse(text) : {};
    if (!res.ok) throw new Error((body as { message?: string }).message ?? `HTTP ${res.status}`);
    return body as T;
  };

  ipcMain.handle('app:info', (): AppInfo => ({
    name: deps.appName,
    version: deps.version,
    platform: process.platform,
    port: handle.port,
    hubUrl: `http://${deps.localAddress}:${handle.port}`,
    addresses: handle.addresses,
    oauthConfigured: deps.oauthConfigured,
    localAddress: deps.localAddress,
  }));

  /* ---------------------------------- auth ---------------------------------- */

  ipcMain.handle('auth:session', (): SessionInfo => ({
    token: settings.getToken(),
    account: settings.getAccount(),
  }));

  ipcMain.handle('auth:device:start', async (): Promise<DeviceFlowStart> => {
    const flow = await api<DeviceFlowStart>('/api/auth/device/start', { method: 'POST', body: '{}' });
    if (flow.verificationUri) void shell.openExternal(flow.verificationUri);
    return flow;
  });

  ipcMain.handle('auth:device:poll', async (_e, deviceCode: string): Promise<DeviceFlowPoll> => {
    const res = await api<{ status?: string; token?: string; account?: Account }>('/api/auth/device/poll', {
      method: 'POST',
      body: JSON.stringify({ deviceCode }),
    });
    if (res.token && res.account) {
      settings.setSession(res.token, res.account);
      deps.emit({ type: 'auth:changed', payload: res.account });
      return { status: 'ok', token: res.token, account: res.account };
    }
    return { status: (res.status as 'pending') ?? 'pending' };
  });

  ipcMain.handle('auth:local', async (): Promise<SessionInfo> => {
    const res = await api<{ token: string; account: Account }>('/api/auth/local', {
      method: 'POST',
      body: JSON.stringify({ name: '本机用户' }),
    });
    settings.setSession(res.token, res.account);
    deps.emit({ type: 'auth:changed', payload: res.account });
    return { token: res.token, account: res.account };
  });

  ipcMain.handle('auth:logout', () => {
    settings.clearSession();
    deps.emit({ type: 'auth:changed', payload: null });
  });

  /* --------------------------------- pairing -------------------------------- */

  ipcMain.handle('pair:code', async (): Promise<PairCode> => {
    const token = settings.getToken();
    if (!token) throw new Error('Not signed in');
    const res = await api<{ code: string; expiresAt: number; ttlMs: number; wsUrl: string; httpUrl: string }>('/api/pair/code', {
      token,
    });
    const host = deps.localAddress;
    const qrPayload = `phonebridge://pair?host=${encodeURIComponent(host)}&port=${handle.port}&code=${res.code}`;
    const qrDataUrl = await QRCode.toDataURL(qrPayload, {
      margin: 1,
      width: 320,
      color: { dark: '#0f1115', light: '#ffffff' },
    });
    return { ...res, qrDataUrl, qrPayload };
  });

  /* --------------------------------- devices -------------------------------- */

  ipcMain.handle('devices:list', async () => {
    const token = settings.getToken();
    if (!token) return [];
    const res = await api<{ devices: unknown[] }>('/api/devices', { token });
    return res.devices;
  });

  ipcMain.handle('devices:revoke', async (_e, id: string) => {
    const token = settings.getToken();
    if (!token) return;
    await api(`/api/devices/${id}`, { method: 'DELETE', token });
  });

  /* ---------------------------------- input --------------------------------- */

  ipcMain.handle('input:type', async (_e, text: string) => {
    const s = settings.get();
    return typeText(text, { submit: s.autoSubmit });
  });

  ipcMain.handle('input:copy', (_e, text: string) => {
    clipboard.writeText(text);
  });

  /* -------------------------------- settings -------------------------------- */

  ipcMain.handle('settings:get', () => settings.get());
  ipcMain.handle('settings:set', (_e, patch) => settings.set(patch));

  /* ---------------------------------- shell --------------------------------- */

  ipcMain.handle('shell:open', (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return shell.openExternal(url);
    return undefined;
  });

  ipcMain.on('window:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());
  ipcMain.on('window:hide', (e) => BrowserWindow.fromWebContents(e.sender)?.hide());
  ipcMain.on('window:alwaysOnTop', (e, flag: boolean) => BrowserWindow.fromWebContents(e.sender)?.setAlwaysOnTop(Boolean(flag)));
}
