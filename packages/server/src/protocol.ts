/**
 * Wire protocol shared by the Electron desktop app, the Android app and the LAN hub.
 * Keep this file in sync with packages/android/app/src/main/java/com/phonebridge/app/util/Protocol.kt
 */

export type Role = 'desktop' | 'phone';

export interface Account {
  id: string;
  login: string;
  name?: string;
  avatarUrl?: string;
  provider: 'github' | 'local';
}

export interface PeerInfo {
  peerId: string;
  role: Role;
  name: string;
  platform: string;
  deviceId?: string;
  connectedAt: number;
}

export type SignalKind = 'offer' | 'answer' | 'candidate';

export type ControlAction =
  | 'camera.switch'
  | 'camera.facing'
  | 'torch'
  | 'mic.mute'
  | 'voice.start'
  | 'voice.stop'
  | 'volume'
  | 'ping';

/* ------------------------------ client -> hub ------------------------------ */

export interface ClientHello {
  type: 'hello';
  token: string;
  name?: string;
  platform?: string;
  deviceId?: string;
}

export interface ClientSignal {
  type: 'signal';
  to: string;
  kind: SignalKind;
  payload: unknown;
}

export interface ClientControl {
  type: 'control';
  to: string;
  action: ControlAction;
  value?: unknown;
}

export interface ClientPing {
  type: 'ping';
  ts: number;
}

export type ClientMessage = ClientHello | ClientSignal | ClientControl | ClientPing | { type: 'bye' };

/* ------------------------------ hub -> client ------------------------------ */

export interface ServerHelloOk {
  type: 'hello.ok';
  peerId: string;
  role: Role;
  account: Account;
  peers: PeerInfo[];
  hub: { name: string; version: string; port: number };
}

export interface ServerPeers {
  type: 'peers';
  peers: PeerInfo[];
}

export interface ServerPeerEvent {
  type: 'peer.joined' | 'peer.left';
  peer: PeerInfo;
}

export interface ServerSignal {
  type: 'signal';
  from: string;
  kind: SignalKind;
  payload: unknown;
}

export interface ServerControl {
  type: 'control';
  from: string;
  action: ControlAction;
  value?: unknown;
}

export interface ServerError {
  type: 'error';
  code: string;
  message: string;
}

export interface ServerPong {
  type: 'pong';
  ts: number;
}

export type ServerMessage =
  | ServerHelloOk
  | ServerPeers
  | ServerPeerEvent
  | ServerSignal
  | ServerControl
  | ServerError
  | ServerPong;

/* --------------------------------- REST API -------------------------------- */

export interface DeviceFlowStart {
  configured: boolean;
  userCode?: string;
  verificationUri?: string;
  expiresIn?: number;
  interval?: number;
  deviceCode?: string;
  message?: string;
}

export interface AuthResult {
  token: string;
  account: Account;
  expiresIn: number;
}

export interface PairRedeemResult {
  token: string;
  account: Account;
  deviceId: string;
  wsUrl: string;
  hub: { name: string; version: string };
}

/** Data-channel messages exchanged directly between the phone and the desktop. */
export type DataChannelMessage =
  | { type: 'stt'; text: string; final: boolean; lang?: string }
  | { type: 'camera'; facing: 'front' | 'back'; torch: boolean }
  | { type: 'cmd'; action: ControlAction; value?: unknown }
  | { type: 'hello'; device: string; platform: string; appVersion: string }
  | { type: 'stats'; rttMs?: number; videoKbps?: number };
