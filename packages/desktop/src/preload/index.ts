import { contextBridge, ipcRenderer } from 'electron';
import type { BridgeApi } from '../shared/api';

const api: BridgeApi = {
  info: () => ipcRenderer.invoke('app:info'),
  auth: {
    session: () => ipcRenderer.invoke('auth:session'),
    ensure: () => ipcRenderer.invoke('auth:ensure'),
  },
  pair: {
    code: (host) => ipcRenderer.invoke('pair:code', host),
  },
  devices: {
    list: () => ipcRenderer.invoke('devices:list'),
    revoke: (id) => ipcRenderer.invoke('devices:revoke', id),
  },
  input: {
    copy: (text) => ipcRenderer.invoke('input:copy', text),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (patch) => ipcRenderer.invoke('settings:set', patch),
  },
  diag: {
    run: () => ipcRenderer.invoke('diag:run'),
    fix: (kind) => ipcRenderer.invoke('diag:fix', kind),
  },
  shell: {
    open: (url) => ipcRenderer.invoke('shell:open', url),
  },
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    hide: () => ipcRenderer.send('window:hide'),
    setAlwaysOnTop: (flag) => ipcRenderer.send('window:alwaysOnTop', flag),
    setZoom: (factor) => ipcRenderer.invoke('window:setZoom', factor),
    getZoom: () => ipcRenderer.invoke('window:getZoom'),
  },
  update: {
    check: () => ipcRenderer.invoke('update:check'),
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
