import http from 'node:http';
import os from 'node:os';
import { WebSocketServer } from 'ws';
import { DEFAULT_PORT, normalizeConfig, type HubConfig } from './config';
import { Discovery, localAddresses, type LanAddress } from './discovery';
import { Hub } from './hub';
import { createApp } from './http';
import { Logger } from './logger';
import { PairingService } from './pairing';
import { Store } from './store';

export * from './protocol';
export { localAddresses, preferredAddress } from './discovery';
export type { HubConfig } from './config';
export type { LanAddress, AddressKind } from './discovery';

export interface BridgeHandle {
  port: number;
  httpUrl: string;
  wsUrl: string;
  addresses: LanAddress[];
  store: Store;
  hub: Hub;
  pairing: PairingService;
  stop: () => Promise<void>;
}

async function listen(server: http.Server, port: number, host: string): Promise<number> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const candidate = port + attempt;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(candidate, host);
      });
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    }
  }
  throw new Error(`No free port found starting at ${port}`);
}

/**
 * Boots the whole LAN hub: REST API (local session + pairing), WebSocket
 * signaling and mDNS advertising. Everything stays on the local network — the
 * hub never makes an outbound request.
 */
export async function startBridge(input: Partial<HubConfig> & { dataDir: string; verbose?: boolean }): Promise<BridgeHandle> {
  const config = normalizeConfig(input);
  const log = new Logger('hub', Boolean(input.verbose));
  const store = new Store(config.dataDir);
  const pairing = new PairingService();
  // The hub is created after the express app, but unpairing needs to reach the
  // live peer registry — hence the indirection.
  let hubRef: Hub | null = null;
  const app = createApp(
    store,
    pairing,
    {
      appName: config.appName,
      version: config.version,
      port: config.port,
      publicDir: config.publicDir,
      dataDir: config.dataDir,
      onDeviceRevoked: (deviceId) => hubRef?.kickDevice(deviceId),
    },
    log,
  );

  const server = http.createServer(app);
  // Signaling is a stream of tiny JSON frames. Nagle would batch them for up to
  // ~40 ms waiting for more data — pure added latency on a LAN where the next
  // frame is always small. TCP_NODELAY sends every SDP/ICE frame immediately.
  server.on('connection', (socket) => socket.setNoDelay(true));
  const port = await listen(server, config.port ?? DEFAULT_PORT, config.host);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 4 * 1024 * 1024,
    // Compression on a 200-byte ICE/SDP message costs CPU and adds a round of
    // buffering for a negligible size win. Off keeps signaling immediate.
    perMessageDeflate: false,
  });
  const hub = new Hub(store, log, { name: config.appName, version: config.version, port });
  hubRef = hub;
  hub.start();

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url ?? '/ws', `http://${req.headers.host ?? 'localhost'}`);
    hub.handleConnection(ws, url);
  });

  const discovery = new Discovery(log);
  if (config.advertise) {
    discovery.start({ name: config.appName, port, version: config.version });
  }

  const addresses = localAddresses();
  log.info(`hub listening on http://${config.host}:${port} (${os.hostname()})`);
  for (const addr of addresses) {
    log.info(`  → reachable at http://${addr.address}:${port}  (${addr.iface})`);
  }
  log.info('offline mode — no external services are contacted');

  return {
    port,
    httpUrl: `http://${addresses[0]?.address ?? '127.0.0.1'}:${port}`,
    wsUrl: `ws://${addresses[0]?.address ?? '127.0.0.1'}:${port}/ws`,
    addresses,
    store,
    hub,
    pairing,
    stop: async () => {
      discovery.stop();
      hub.stop();
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
        server.close(() => resolve());
      });
      store.flushNow();
    },
  };
}
