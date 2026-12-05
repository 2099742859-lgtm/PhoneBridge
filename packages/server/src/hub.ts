import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type {
  ClientMessage,
  PeerInfo,
  Role,
  ServerControl,
  ServerMessage,
  ServerPeerEvent,
  ServerSignal,
} from './protocol';
import { verifyToken, type TokenPayload } from './auth';
import { Store } from './store';
import { Logger } from './logger';

interface Peer {
  id: string;
  role: Role;
  accountId: string;
  login: string;
  deviceId?: string;
  name: string;
  platform: string;
  connectedAt: number;
  ws: WebSocket;
  alive: boolean;
}

export interface HubOptions {
  name: string;
  version: string;
  port: number;
}

/**
 * Peer registry + WebRTC signaling relay. The hub never sees media: it only
 * forwards SDP/ICE and small control messages between peers of the same account.
 */
export class Hub extends EventEmitter {
  private peers = new Map<string, Peer>();
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: Store,
    private readonly log: Logger,
    private readonly options: HubOptions,
  ) {
    super();
  }

  start(): void {
    this.heartbeat = setInterval(() => {
      for (const peer of this.peers.values()) {
        if (!peer.alive) {
          this.log.warn(`peer ${peer.id} (${peer.name}) missed heartbeat, closing`);
          peer.ws.terminate();
          continue;
        }
        peer.alive = false;
        try {
          peer.ws.ping();
        } catch {
          /* ignore */
        }
      }
    }, 25_000);
  }

  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const peer of this.peers.values()) {
      try {
        peer.ws.close(1001, 'hub shutting down');
      } catch {
        /* ignore */
      }
    }
    this.peers.clear();
  }

  listPeers(accountId: string): PeerInfo[] {
    return [...this.peers.values()]
      .filter((p) => p.accountId === accountId)
      .map((p) => this.toInfo(p));
  }

  /**
   * Drops every live socket belonging to a device. Unpairing has to be more
   * than a flag in the store — otherwise the phone stays connected with a
   * still-valid JWT and the desktop keeps streaming.
   */
  kickDevice(deviceId: string, reason = 'device unpaired'): number {
    let dropped = 0;
    for (const peer of [...this.peers.values()]) {
      if (peer.deviceId !== deviceId) continue;
      dropped += 1;
      try {
        this.sendRaw(peer.ws, { type: 'error', code: 'device_revoked', message: reason });
        peer.ws.close(4403, reason);
      } catch {
        /* already gone */
      }
      this.peers.delete(peer.id);
      this.broadcast(peer.accountId, { type: 'peer.left', peer: this.toInfo(peer) }, { role: 'desktop' });
    }
    return dropped;
  }

  sendTo(peerId: string, msg: ServerMessage): boolean {
    const peer = this.peers.get(peerId);
    if (!peer || peer.ws.readyState !== WebSocket.OPEN) return false;
    peer.ws.send(JSON.stringify(msg));
    return true;
  }

  /** Send to every peer of an account, optionally filtered by role. */
  broadcast(accountId: string, msg: ServerMessage, opts?: { except?: string; role?: Role }): void {
    for (const peer of this.peers.values()) {
      if (peer.accountId !== accountId) continue;
      if (opts?.except && peer.id === opts.except) continue;
      if (opts?.role && peer.role !== opts.role) continue;
      if (peer.ws.readyState === WebSocket.OPEN) peer.ws.send(JSON.stringify(msg));
    }
  }

  /** Handle a freshly upgraded websocket. Auth happens before `hello`. */
  handleConnection(ws: WebSocket, url: URL): void {
    const token = url.searchParams.get('token') ?? '';
    const payload = verifyToken(token, this.store.secret) as TokenPayload | null;
    if (!payload) {
      this.sendRaw(ws, { type: 'error', code: 'unauthorized', message: 'Invalid or expired token' });
      ws.close(4401, 'unauthorized');
      return;
    }

    const role = payload.role;
    if (payload.did) {
      const device = this.store.getDevice(payload.did);
      if (!device || device.revoked) {
        this.sendRaw(ws, { type: 'error', code: 'device_revoked', message: 'This device was unpaired' });
        ws.close(4403, 'device revoked');
        return;
      }
      this.store.touchDevice(payload.did);
    }

    const peer: Peer = {
      id: randomUUID(),
      role,
      accountId: payload.sub,
      login: payload.login,
      deviceId: payload.did,
      name: url.searchParams.get('name')?.slice(0, 64) || (role === 'desktop' ? 'Desktop' : 'Android'),
      platform: url.searchParams.get('platform')?.slice(0, 32) || (role === 'desktop' ? 'windows' : 'android'),
      connectedAt: Date.now(),
      ws,
      alive: true,
    };
    this.peers.set(peer.id, peer);

    ws.on('pong', () => {
      peer.alive = true;
    });

    ws.on('message', (raw) => {
      peer.alive = true;
      this.handleMessage(peer, raw.toString());
    });

    ws.on('close', () => {
      this.peers.delete(peer.id);
      const event: ServerPeerEvent = { type: 'peer.left', peer: this.toInfo(peer) };
      this.broadcast(peer.accountId, event);
      this.log.info(`${peer.role} "${peer.name}" disconnected (${peer.id.slice(0, 8)})`);
      this.emit('peer.left', this.toInfo(peer));
    });

    ws.on('error', (err) => {
      this.log.warn(`socket error for ${peer.id.slice(0, 8)}: ${err.message}`);
    });

    this.log.info(`${peer.role} "${peer.name}" connected (${peer.id.slice(0, 8)}) from ${peer.platform}`);
    this.sendRaw(ws, {
      type: 'hello.ok',
      peerId: peer.id,
      role: peer.role,
      account: this.store.getAccount(peer.accountId) ?? {
        id: peer.accountId,
        login: peer.login,
        provider: 'local',
      },
      peers: this.listPeers(peer.accountId).filter((p) => p.peerId !== peer.id),
      hub: { name: this.options.name, version: this.options.version, port: this.options.port },
    });

    const joined: ServerPeerEvent = { type: 'peer.joined', peer: this.toInfo(peer) };
    this.broadcast(peer.accountId, joined, { except: peer.id });
    this.emit('peer.joined', this.toInfo(peer));
  }

  private handleMessage(peer: Peer, raw: string): void {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      this.sendRaw(peer.ws, { type: 'error', code: 'bad_json', message: 'Malformed message' });
      return;
    }

    switch (msg.type) {
      case 'ping':
        this.sendRaw(peer.ws, { type: 'pong', ts: msg.ts });
        return;

      case 'bye':
        peer.ws.close(1000, 'bye');
        return;

      case 'signal': {
        const target = this.peers.get(msg.to);
        if (!target || target.accountId !== peer.accountId) {
          this.sendRaw(peer.ws, { type: 'error', code: 'no_peer', message: 'Target peer is not connected' });
          return;
        }
        const out: ServerSignal = { type: 'signal', from: peer.id, kind: msg.kind, payload: msg.payload };
        target.ws.send(JSON.stringify(out));
        return;
      }

      case 'control': {
        const target = this.peers.get(msg.to);
        if (!target || target.accountId !== peer.accountId) {
          this.sendRaw(peer.ws, { type: 'error', code: 'no_peer', message: 'Target peer is not connected' });
          return;
        }
        const out: ServerControl = { type: 'control', from: peer.id, action: msg.action, value: msg.value };
        target.ws.send(JSON.stringify(out));
        return;
      }

      case 'hello':
        // Already authenticated on upgrade; ignore duplicate hellos.
        return;

      default:
        this.sendRaw(peer.ws, { type: 'error', code: 'unknown_type', message: `Unknown message type` });
    }
  }

  private sendRaw(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private toInfo(peer: Peer): PeerInfo {
    return {
      peerId: peer.id,
      role: peer.role,
      name: peer.name,
      platform: peer.platform,
      deviceId: peer.deviceId,
      connectedAt: peer.connectedAt,
    };
  }
}
