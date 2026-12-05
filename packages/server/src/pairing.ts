import { randomInt } from 'node:crypto';
import { PAIR_CODE_TTL_MS } from './config';

interface PairEntry {
  code: string;
  accountId: string;
  expiresAt: number;
  attempts: number;
}

/**
 * Short-lived numeric pairing codes. The desktop shows the code (and a QR code
 * that embeds it); the phone redeems it once and gets its own long-lived device
 * token, so the desktop token never leaves the desktop.
 */
export class PairingService {
  private codes = new Map<string, PairEntry>();

  issue(accountId: string): { code: string; expiresAt: number } {
    this.sweep();
    let code = '';
    do {
      code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    } while (this.codes.has(code));
    const entry: PairEntry = { code, accountId, expiresAt: Date.now() + PAIR_CODE_TTL_MS, attempts: 0 };
    this.codes.set(code, entry);
    return { code, expiresAt: entry.expiresAt };
  }

  peek(code: string): PairEntry | undefined {
    const entry = this.codes.get(code);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      this.codes.delete(code);
      return undefined;
    }
    return entry;
  }

  /** Consume a code. Returns the account id on success. */
  redeem(code: string): { ok: true; accountId: string } | { ok: false; reason: 'invalid' | 'expired' | 'locked' } {
    this.sweep();
    const entry = this.codes.get(code);
    if (!entry) return { ok: false, reason: 'invalid' };
    if (entry.expiresAt < Date.now()) {
      this.codes.delete(code);
      return { ok: false, reason: 'expired' };
    }
    entry.attempts += 1;
    if (entry.attempts > 5) {
      this.codes.delete(code);
      return { ok: false, reason: 'locked' };
    }
    this.codes.delete(code);
    return { ok: true, accountId: entry.accountId };
  }

  private sweep(): void {
    const now = Date.now();
    for (const [code, entry] of this.codes) {
      if (entry.expiresAt < now) this.codes.delete(code);
    }
  }
}
