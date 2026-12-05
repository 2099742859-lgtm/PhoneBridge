import type { Account } from '@phonebridge/server';

export interface AppInfo {
  name: string;
  version: string;
  platform: NodeJS.Platform;
  port: number;
  hubUrl: string;
  addresses: { iface: string; address: string; isPrivate: boolean }[];
  oauthConfigured: boolean;
  localAddress: string;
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
}

export interface DeviceFlowStart {
  configured: boolean;
  userCode?: string;
  verificationUri?: string;
  expiresIn?: number;
  interval?: number;
  deviceCode?: string;
  message?: string;
}

export type DeviceFlowPoll =
  | { status: 'pending' | 'slow_down' | 'expired' | 'denied' }
  | { status: 'ok'; token: string; account: Account };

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
}

export interface BridgeApi {
  info(): Promise<AppInfo>;
  auth: {
    session(): Promise<SessionInfo>;
    startDeviceFlow(): Promise<DeviceFlowStart>;
    pollDeviceFlow(deviceCode: string): Promise<DeviceFlowPoll>;
    local(): Promise<SessionInfo>;
    logout(): Promise<void>;
  };
  pair: {
    code(): Promise<PairCode>;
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
  shell: {
    open(url: string): Promise<void>;
  };
  window: {
    minimize(): void;
    hide(): void;
    setAlwaysOnTop(flag: boolean): void;
  };
  onHubEvent(cb: (event: { type: string; payload?: unknown }) => void): () => void;
}
