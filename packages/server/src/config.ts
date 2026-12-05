export interface HubConfig {
  /** TCP port the LAN hub listens on. */
  port: number;
  /** Bind address, defaults to 0.0.0.0 so phones on the LAN can reach it. */
  host?: string;
  /** Where the JSON store lives. */
  dataDir: string;
  /** Publish the `_phonebridge._tcp` mDNS record so the Android app can auto-discover. */
  advertise?: boolean;
  /** Optional folder that is served over HTTP (drop `PhoneBridge.apk` in it for one-click install). */
  publicDir?: string;
  /** Display name advertised on the LAN. */
  appName?: string;
  /** Semantic version, shown in the UI. */
  version?: string;
}

export const DEFAULT_PORT = 8787;
export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * PhoneBridge is fully offline: there is no third-party identity provider and
 * no outbound network call anywhere in the hub. The desktop silently creates a
 * local account on first launch and signs its own JWT with a key generated on
 * this machine.
 */
export function normalizeConfig(input: Partial<HubConfig> & { dataDir: string }): Required<Omit<HubConfig, 'publicDir'>> & {
  publicDir: string;
} {
  return {
    port: input.port ?? DEFAULT_PORT,
    host: input.host ?? '0.0.0.0',
    dataDir: input.dataDir,
    advertise: input.advertise ?? true,
    publicDir: input.publicDir ?? '',
    appName: input.appName ?? 'PhoneBridge',
    version: input.version ?? '1.0.0',
  };
}
