import os from 'node:os';
import { Bonjour, Service } from 'bonjour-service';
import { Logger } from './logger';

export interface DiscoveryOptions {
  name: string;
  port: number;
  version: string;
}

export interface LanAddress {
  iface: string;
  address: string;
  isPrivate: boolean;
}

/** IPv4 addresses that a phone on the same Wi-Fi can actually reach. */
export function localAddresses(): LanAddress[] {
  const out: LanAddress[] = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs ?? []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const isPrivate =
        addr.address.startsWith('10.') ||
        addr.address.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(addr.address);
      out.push({ iface: name, address: addr.address, isPrivate });
    }
  }
  // Prefer real LAN addresses over VPN / virtual adapters.
  return out.sort((a, b) => Number(b.isPrivate) - Number(a.isPrivate));
}

/**
 * Advertises `_phonebridge._tcp` so the Android app can find the desktop
 * without typing an IP. mDNS is best-effort: many corporate networks and some
 * Windows firewall profiles block multicast, so the app also supports manual
 * address entry.
 */
export class Discovery {
  private bonjour: Bonjour | null = null;
  private service: Service | null = null;

  constructor(private readonly log: Logger) {}

  start(opts: DiscoveryOptions): void {
    try {
      this.bonjour = new Bonjour();
      this.service = this.bonjour.publish({
        name: `${opts.name} (${os.hostname()})`,
        type: 'phonebridge',
        port: opts.port,
        txt: { v: opts.version, host: os.hostname(), path: '/ws' },
      });
      this.service.on('up', () => this.log.info(`mDNS: advertising _phonebridge._tcp on port ${opts.port}`));
      this.service.on('error', (err: Error) => this.log.warn(`mDNS error: ${err.message}`));
    } catch (err) {
      this.log.warn(`mDNS unavailable, falling back to manual IP entry: ${(err as Error).message}`);
    }
  }

  stop(): void {
    try {
      this.service?.stop?.();
      this.bonjour?.destroy();
    } catch {
      /* ignore */
    }
    this.service = null;
    this.bonjour = null;
  }
}
