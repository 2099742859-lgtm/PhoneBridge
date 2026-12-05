/**
 * GitHub OAuth 2.0 Device Flow (RFC 8628).
 *
 * Device Flow is the only OAuth flow that is safe for a desktop binary: no
 * client secret has to be embedded in the app, and the user authorises from a
 * real browser. Enable it once in GitHub → Settings → Developer settings →
 * OAuth Apps → your app → "Enable Device Flow".
 */

const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const USER_URL = 'https://api.github.com/user';

export interface DeviceCodeGrant {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface GithubUser {
  id: number;
  login: string;
  name?: string;
  avatar_url?: string;
}

export type PollOutcome =
  | { status: 'pending' }
  | { status: 'slow_down' }
  | { status: 'expired' }
  | { status: 'denied' }
  | { status: 'ok'; accessToken: string };

export async function startDeviceFlow(clientId: string, scope: string): Promise<DeviceCodeGrant> {
  const res = await fetch(DEVICE_CODE_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'PhoneBridge',
    },
    body: JSON.stringify({ client_id: clientId, scope }),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok || data.error) {
    throw new Error(
      `GitHub device flow rejected (${String(data.error ?? res.status)}): ${String(data.error_description ?? 'check that Device Flow is enabled for your OAuth App')}`,
    );
  }
  return {
    deviceCode: String(data.device_code),
    userCode: String(data.user_code),
    verificationUri: String(data.verification_uri),
    expiresIn: Number(data.expires_in ?? 900),
    interval: Number(data.interval ?? 5),
  };
}

export async function pollDeviceFlow(clientId: string, deviceCode: string): Promise<PollOutcome> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'PhoneBridge',
    },
    body: JSON.stringify({
      client_id: clientId,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (data.access_token) return { status: 'ok', accessToken: String(data.access_token) };
  switch (String(data.error ?? '')) {
    case 'authorization_pending':
      return { status: 'pending' };
    case 'slow_down':
      return { status: 'slow_down' };
    case 'expired_token':
      return { status: 'expired' };
    case 'access_denied':
      return { status: 'denied' };
    default:
      return { status: 'denied' };
  }
}

export async function fetchGithubUser(accessToken: string): Promise<GithubUser> {
  const res = await fetch(USER_URL, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': 'PhoneBridge',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!res.ok) throw new Error(`GitHub /user failed with ${res.status}`);
  const u = (await res.json()) as GithubUser;
  if (!u?.login) throw new Error('GitHub /user returned no login');
  return u;
}
