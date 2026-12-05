import fs from 'node:fs';
import path from 'node:path';
import type { Account } from '@phonebridge/server';
import type { DesktopSettings } from '../shared/api';

const DEFAULTS: DesktopSettings = {
  autoInject: true,
  pushSystemAudio: true,
  dictationLanguage: 'zh-CN',
  autoSubmit: false,
  minimizeToTray: true,
  micBridge: false,
  micSinkId: '',
  virtualCam: false,
  uiScale: 0,
  pairHost: '',
};

interface Persisted extends DesktopSettings {
  token?: string;
  account?: Account;
}

/** Small JSON settings file inside Electron's userData folder. */
export class Settings {
  private readonly file: string;
  private data: Persisted;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'settings.json');
    this.data = { ...DEFAULTS, ...this.read() };
  }

  private read(): Partial<Persisted> {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Persisted>;
    } catch {
      return {};
    }
  }

  private write(): void {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8');
    } catch {
      /* non fatal */
    }
  }

  get(): DesktopSettings {
    const { token: _t, account: _a, ...rest } = this.data;
    return rest;
  }

  set(patch: Partial<DesktopSettings>): DesktopSettings {
    this.data = { ...this.data, ...patch };
    this.write();
    return this.get();
  }

  getToken(): string | null {
    return this.data.token ?? null;
  }

  getAccount(): Account | null {
    return this.data.account ?? null;
  }

  setSession(token: string, account: Account): void {
    this.data.token = token;
    this.data.account = account;
    this.write();
  }

  clearSession(): void {
    delete this.data.token;
    delete this.data.account;
    this.write();
  }
}
