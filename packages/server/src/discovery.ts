import os from 'node:os';
import { Bonjour, Service } from 'bonjour-service';
import { Logger } from './logger';

export interface DiscoveryOptions {
  name: string;
  port: number;
  version: string;
}

export type AddressKind = 'lan' | 'virtual' | 'vpn' | 'other';

export interface LanAddress {
  iface: string;
  address: string;
  isPrivate: boolean;
  kind: AddressKind;
  /** Higher is better. Used to pick the address a phone is most likely to reach. */
  score: number;
  /** Human label shown in the UI, e.g. "Wi-Fi · 192.168.1.7". */
  label: string;
}

/**
 * Interface names that look like a real NIC. Windows reports "Wi-Fi" / "以太网",
 * macOS "en0", Linux "wlan0" / "eth0" / "enp3s0".
 */
const REAL_NIC = /^(wi-?fi|wlan\d*|ethernet|以太网|无线|en\d+|eth\d+|enp\w+|wlp\w+|enx\w+)/i;

/**
 * Virtual adapters. These are extremely common on developer machines (WSL,
 * Docker, Hyper-V, VMware, VirtualBox) and they are *also* in private ranges,
 * so an address-only check happily picks one — and the phone can never route
 * to it. This is the single most common "paired but nothing works" cause.
 */
const VIRTUAL_NIC =
  /(vethernet|hyper-v|wsl|docker|vmware|virtualbox|vbox|virtual|loopback|npcap|tap-|tun\d|utun|bridge|bluetooth|蓝牙|tailscale|zerotier|radmin|hamachi|openvpn|wireguard|ppp\d|teredo|isatap|6to4)/i;

function classify(iface: string, address: string): { kind: AddressKind; score: number } {
  const virtual = VIRTUAL_NIC.test(iface);
  const real = REAL_NIC.test(iface);
  const isPrivate =
    address.startsWith('10.') ||
    address.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address);
  const isLinkLocal = address.startsWith('169.254.');

  if (isLinkLocal) return { kind: 'other', score: -100 };

  let kind: AddressKind = 'other';
  if (virtual) {
    kind = /tailscale|zerotier|openvpn|wireguard|ppp\d|utun|tun\d/i.test(iface) ? 'vpn' : 'virtual';
  } else if (real) {
    kind = 'lan';
  } else if (isPrivate) {
    kind = 'lan';
  }

  let score = 0;
  // A real, non-virtual NIC is by far the best candidate.
  if (kind === 'lan') score += 100;
  if (real) score += 40;
  // 192.168.x is the classic home router range; 10.x is common in offices.
  if (address.startsWith('192.168.')) score += 25;
  else if (address.startsWith('10.')) score += 18;
  else if (isPrivate) score += 8;
  // Deprioritise but keep as fallback.
  if (kind === 'virtual') score -= 60;
  if (kind === 'vpn') score -= 80;
  if (!isPrivate) score -= 30;

  return { kind, score };
}

/**
 * IPv4 addresses ordered by how likely a phone on the same Wi-Fi can reach them.
 * `localAddresses()[0]` is the address that should be shown to the user and put
 * into the pairing QR code.
 */
export function localAddresses(): LanAddress[] {
  const out: LanAddress[] = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const isPrivate =
        addr.address.startsWith('10.') ||
        addr.address.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(addr.address);
      const { kind, score } = classify(iface, addr.address);
      out.push({
        iface,
        address: addr.address,
        isPrivate,
        kind,
        score,
        label: `${iface} · ${addr.address}`,
      });
    }
  }
  return out.sort((a, b) => b.score - a.score || a.iface.localeCompare(b.iface));
}

/** Best guess at the address to hand to the phone. */
export function preferredAddress(): LanAddress | null {
  return localAddresses()[0] ?? null;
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
