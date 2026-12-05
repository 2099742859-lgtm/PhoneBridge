import type { Account } from '@phonebridge/server';

export type AddressKind = 'lan' | 'virtual' | 'vpn' | 'other';

export interface AddressInfo {
  iface: string;
  address: string;
  kind: AddressKind;
  score: number;
  label: string;
}

export interface AppInfo {
  name: string;
  version: string;
  platform: NodeJS.Platform;
  port: number;
  /** Address a phone should connect to (already the best candidate). */
  localAddress: string;
  addresses: AddressInfo[];
  offline: true;
}

export interface SessionInfo {
  token: string | null;
  account: Account | null;
}

export interface DeviceInfo {
  id: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number;
  revoked?: boolean;
}

export interface PairCode {
  code: string;
  expiresAt: number;
  ttlMs: number;
  wsUrl: string;
  httpUrl: string;
  qrDataUrl: string;
  qrPayload: string;
  /** Address the QR code and URL were built from. */
  host: string;
  port: number;
}

export interface DesktopSettings {
  autoInject: boolean;
  pushSystemAudio: boolean;
  dictationLanguage: 'zh-CN' | 'en-US';
  autoSubmit: boolean;
  minimizeToTray: boolean;
  /** Route the phone microphone into a virtual cable so apps see it as a mic. */
  micBridge: boolean;
  /** deviceId of the audio *output* the phone mic is played into. */
  micSinkId: string;
  /** Push the phone video into the DirectShow virtual camera. */
  virtualCam: boolean;
  /** UI scale factor. 0 means "fit the window automatically". */
  uiScale: number;
  /** LAN address the user picked for pairing (empty = auto). */
  pairHost: string;
}

export type DiagLevel = 'ok' | 'warn' | 'fail' | 'info';

export interface DiagItem {
  id: string;
  title: string;
  level: DiagLevel;
  detail: string;
  /** Optional one-click fix offered to the user. */
  fix?: 'install-vcam' | 'install-cable' | 'open-firewall' | 'open-cable' | 'open-device-manager';
}

export interface DiagReport {
  at: number;
  items: DiagItem[];
}

export interface BridgeApi {
  info(): Promise<AppInfo>;
  auth: {
    session(): Promise<SessionInfo>;
    /** Idempotently creates/returns the local account. */
    ensure(): Promise<SessionInfo>;
  };
  pair: {
    code(host?: string): Promise<PairCode>;
  };
  devices: {
    list(): Promise<DeviceInfo[]>;
    revoke(id: string): Promise<void>;
  };
  input: {
    type(text: string): Promise<{ ok: boolean; error?: string }>;
    copy(text: string): Promise<void>;
  };
  settings: {
    get(): Promise<DesktopSettings>;
    set(patch: Partial<DesktopSettings>): Promise<DesktopSettings>;
  };
  diag: {
    run(): Promise<DiagReport>;
    fix(kind: NonNullable<DiagItem['fix']>): Promise<{ ok: boolean; message: string }>;
  };
  shell: {
    open(url: string): Promise<void>;
  };
  window: {
    minimize(): void;
    hide(): void;
    setAlwaysOnTop(flag: boolean): void;
    setZoom(factor: number): Promise<number>;
    getZoom(): Promise<number>;
  };
  onHubEvent(cb: (event: { type: string; payload?: unknown }) => void): () => void;
}
