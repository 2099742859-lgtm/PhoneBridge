export interface HubConfig {
  /** TCP port the LAN hub listens on. */
  port: number;
  /** Bind address, defaults to 0.0.0.0 so phones on the LAN can reach it. */
  host?: string;
  /** Where the JSON store lives. */
  dataDir: string;
  /** GitHub OAuth App client id. When empty the hub runs in local (no-OAuth) mode. */
  githubClientId?: string;
  /** OAuth scopes requested from GitHub. */
  githubScopes?: string;
  /** Publish the `_phonebridge._tcp` mDNS record so the Android app can auto-discover. */
  advertise?: boolean;
  /** Optional folder that is served over HTTP (drop `app-debug.apk` in it for one-click install). */
  publicDir?: string;
  /** Display name advertised on the LAN. */
  appName?: string;
  /** Semantic version, shown in the UI. */
  version?: string;
}

export const DEFAULT_PORT = 8787;
export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export function normalizeConfig(input: Partial<HubConfig> & { dataDir: string }): Required<Omit<HubConfig, 'githubClientId' | 'publicDir'>> & {
  githubClientId: string;
  publicDir: string;
} {
  return {
    port: input.port ?? DEFAULT_PORT,
    host: input.host ?? '0.0.0.0',
    dataDir: input.dataDir,
    githubClientId: input.githubClientId ?? process.env.PHONEBRIDGE_GITHUB_CLIENT_ID ?? '',
    githubScopes: input.githubScopes ?? 'read:user',
    advertise: input.advertise ?? true,
    publicDir: input.publicDir ?? '',
    appName: input.appName ?? 'PhoneBridge',
    version: input.version ?? '1.0.0',
  };
}
