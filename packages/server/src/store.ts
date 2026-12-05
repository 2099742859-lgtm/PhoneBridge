import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Account } from './protocol';

export interface DeviceRecord {
  id: string;
  accountId: string;
  name: string;
  platform: string;
  createdAt: number;
  lastSeenAt: number;
  revoked?: boolean;
}

interface StoreShape {
  version: number;
  secret: string;
  accounts: Record<string, Account>;
  devices: Record<string, DeviceRecord>;
}

const EMPTY: StoreShape = { version: 1, secret: '', accounts: {}, devices: {} };

/**
 * Tiny JSON-backed store. Good enough for a single-user LAN hub and keeps the
 * app dependency free (no native sqlite, no build step on Windows).
 */
export class Store {
  private data: StoreShape;
  private readonly file: string;
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'store.json');
    this.data = this.load();
    if (!this.data.secret) {
      this.data.secret = randomBytes(48).toString('hex');
      this.flush();
    }
  }

  private load(): StoreShape {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreShape>;
      return {
        version: 1,
        secret: parsed.secret ?? '',
        accounts: parsed.accounts ?? {},
        devices: parsed.devices ?? {},
      };
    } catch {
      return { ...EMPTY, accounts: {}, devices: {} };
    }
  }

  /** Debounced atomic write so we never corrupt the file on a hard kill. */
  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => this.flushNow(), 120);
  }

  flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  get secret(): string {
    return this.data.secret;
  }

  upsertAccount(input: Omit<Account, 'id'> & { id?: string; providerId?: string }): Account {
    const key = input.id ?? `${input.provider}:${input.providerId ?? input.login.toLowerCase()}`;
    const existing = this.data.accounts[key];
    const account: Account = {
      id: key,
      login: input.login,
      name: input.name,
      avatarUrl: input.avatarUrl,
      provider: input.provider,
    };
    this.data.accounts[key] = account;
    if (!existing) this.flush();
    else this.flush();
    return account;
  }

  getAccount(id: string): Account | undefined {
    return this.data.accounts[id];
  }

  listAccounts(): Account[] {
    return Object.values(this.data.accounts);
  }

  addDevice(accountId: string, name: string, platform: string): DeviceRecord {
    const device: DeviceRecord = {
      id: randomUUID(),
      accountId,
      name,
      platform,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.data.devices[device.id] = device;
    this.flush();
    return device;
  }

  getDevice(id: string): DeviceRecord | undefined {
    return this.data.devices[id];
  }

  touchDevice(id: string): void {
    const d = this.data.devices[id];
    if (!d) return;
    d.lastSeenAt = Date.now();
    this.flush();
  }

  listDevices(accountId: string): DeviceRecord[] {
    return Object.values(this.data.devices)
      // Revoked devices must disappear from the list, otherwise "unpair" looks
      // like it silently did nothing.
      .filter((d) => d.accountId === accountId && !d.revoked)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  revokeDevice(id: string): boolean {
    const d = this.data.devices[id];
    if (!d) return false;
    d.revoked = true;
    this.flush();
    return true;
  }
}
