import { contextBridge, ipcRenderer } from 'electron';
import type { BridgeApi } from '../shared/api';

const api: BridgeApi = {
  info: () => ipcRenderer.invoke('app:info'),
  auth: {
    session: () => ipcRenderer.invoke('auth:session'),
    startDeviceFlow: () => ipcRenderer.invoke('auth:device:start'),
    pollDeviceFlow: (deviceCode) => ipcRenderer.invoke('auth:device:poll', deviceCode),
    local: () => ipcRenderer.invoke('auth:local'),
    logout: () => ipcRenderer.invoke('auth:logout'),
  },
  pair: {
    code: () => ipcRenderer.invoke('pair:code'),
  },
  devices: {
    list: () => ipcRenderer.invoke('devices:list'),
    revoke: (id) => ipcRenderer.invoke('devices:revoke', id),
  },
  input: {
    type: (text) => ipcRenderer.invoke('input:type', text),
    copy: (text) => ipcRenderer.invoke('input:copy', text),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (patch) => ipcRenderer.invoke('settings:set', patch),
  },
  shell: {
    open: (url) => ipcRenderer.invoke('shell:open', url),
  },
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    hide: () => ipcRenderer.send('window:hide'),
    setAlwaysOnTop: (flag) => ipcRenderer.send('window:alwaysOnTop', flag),
  },
  onHubEvent: (cb) => {
    const listener = (_event: unknown, payload: { type: string; payload?: unknown }) => cb(payload);
    ipcRenderer.on('hub:event', listener);
    return () => {
      ipcRenderer.removeListener('hub:event', listener);
    };
  },
};

contextBridge.exposeInMainWorld('bridge', api);
