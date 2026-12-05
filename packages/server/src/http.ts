import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Account, AuthResult, DeviceFlowStart, PairRedeemResult } from './protocol';
import { SESSION_TTL_SECONDS } from './config';
import { signToken, verifyToken, type TokenPayload } from './auth';
import { fetchGithubUser, pollDeviceFlow, startDeviceFlow } from './oauth-github';
import { PairingService } from './pairing';
import { Store } from './store';
import { localAddresses } from './discovery';
import { Logger } from './logger';

export interface HttpOptions {
  appName: string;
  version: string;
  port: number;
  githubClientId: string;
  githubScopes: string;
  publicDir: string;
  dataDir: string;
}

interface AuthedRequest extends Request {
  token?: TokenPayload;
}

interface PendingFlow {
  clientId: string;
  createdAt: number;
  interval: number;
}

export function createApp(store: Store, pairing: PairingService, opts: HttpOptions, log: Logger): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.use((_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    next();
  });
  app.options('*', (_req, res) => res.sendStatus(204));

  const pendingFlows = new Map<string, PendingFlow>();

  const requireAuth = (req: AuthedRequest, res: Response, next: NextFunction) => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const payload = token ? verifyToken(token, store.secret) : null;
    if (!payload) {
      res.status(401).json({ error: 'unauthorized', message: 'Missing or invalid bearer token' });
      return;
    }
    if (payload.did) {
      const device = store.getDevice(payload.did);
      if (!device || device.revoked) {
        res.status(403).json({ error: 'device_revoked', message: 'This device was unpaired' });
        return;
      }
    }
    req.token = payload;
    next();
  };

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, name: opts.appName, version: opts.version });
  });

  app.get('/api/info', (_req, res) => {
    res.json({
      name: opts.appName,
      version: opts.version,
      port: opts.port,
      hostname: os.hostname(),
      addresses: localAddresses(),
      oauthConfigured: Boolean(opts.githubClientId),
      wsPath: '/ws',
    });
  });

  /* ---------------------------------- OAuth --------------------------------- */

  app.post('/api/auth/device/start', async (_req, res) => {
    if (!opts.githubClientId) {
      const body: DeviceFlowStart = {
        configured: false,
        message:
          'GITHUB_CLIENT_ID is not set. Create a GitHub OAuth App with Device Flow enabled, then set PHONEBRIDGE_GITHUB_CLIENT_ID.',
      };
      res.status(200).json(body);
      return;
    }
    try {
      const grant = await startDeviceFlow(opts.githubClientId, opts.githubScopes);
      pendingFlows.set(grant.deviceCode, {
        clientId: opts.githubClientId,
        createdAt: Date.now(),
        interval: grant.interval,
      });
      const body: DeviceFlowStart = {
        configured: true,
        userCode: grant.userCode,
        verificationUri: grant.verificationUri,
        expiresIn: grant.expiresIn,
        interval: grant.interval,
        deviceCode: grant.deviceCode,
      };
      res.json(body);
    } catch (err) {
      log.error(`device flow start failed: ${(err as Error).message}`);
      res.status(502).json({ error: 'oauth_start_failed', message: (err as Error).message });
    }
  });

  app.post('/api/auth/device/poll', async (req, res) => {
    const deviceCode = String(req.body?.deviceCode ?? '');
    const flow = pendingFlows.get(deviceCode);
    if (!flow) {
      res.status(400).json({ error: 'unknown_flow', message: 'Start the device flow again' });
      return;
    }
    try {
      const outcome = await pollDeviceFlow(flow.clientId, deviceCode);
      if (outcome.status !== 'ok') {
        if (outcome.status === 'expired' || outcome.status === 'denied') pendingFlows.delete(deviceCode);
        res.status(202).json({ status: outcome.status });
        return;
      }
      pendingFlows.delete(deviceCode);
      const user = await fetchGithubUser(outcome.accessToken);
      const account = store.upsertAccount({
        login: user.login,
        name: user.name,
        avatarUrl: user.avatar_url,
        provider: 'github',
        providerId: String(user.id),
      });
      const token = signToken({ sub: account.id, role: 'desktop', login: account.login }, store.secret, SESSION_TTL_SECONDS);
      const body: AuthResult = { token, account, expiresIn: SESSION_TTL_SECONDS };
      log.info(`OAuth login ok: ${account.login}`);
      res.json(body);
    } catch (err) {
      log.error(`device flow poll failed: ${(err as Error).message}`);
      res.status(502).json({ error: 'oauth_poll_failed', message: (err as Error).message });
    }
  });

  /** Local fallback used when no GitHub OAuth App is configured. */
  app.post('/api/auth/local', (req, res) => {
    const label = String(req.body?.name ?? '本机用户').slice(0, 40);
    const account = store.upsertAccount({ login: 'local', name: label, provider: 'local', providerId: 'local' });
    const token = signToken({ sub: account.id, role: 'desktop', login: account.login }, store.secret, SESSION_TTL_SECONDS);
    const body: AuthResult = { token, account, expiresIn: SESSION_TTL_SECONDS };
    res.json(body);
  });

  app.get('/api/me', requireAuth, (req: AuthedRequest, res) => {
    const account = store.getAccount(req.token!.sub);
    if (!account) {
      res.status(404).json({ error: 'no_account' });
      return;
    }
    res.json({ account });
  });

  /* --------------------------------- pairing -------------------------------- */

  app.get('/api/pair/code', requireAuth, (req: AuthedRequest, res) => {
    const { code, expiresAt } = pairing.issue(req.token!.sub);
    const host = req.headers.host ?? `localhost:${opts.port}`;
    const base = host.includes(':') ? host : `${host}:${opts.port}`;
    res.json({
      code,
      expiresAt,
      ttlMs: expiresAt - Date.now(),
      wsUrl: `ws://${base}/ws`,
      httpUrl: `http://${base}/`,
    });
  });

  app.post('/api/pair/redeem', (req, res) => {
    const code = String(req.body?.code ?? '').trim();
    const deviceName = String(req.body?.deviceName ?? 'Android').slice(0, 40);
    const platform = String(req.body?.platform ?? 'android').slice(0, 24);
    if (!/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'bad_code', message: 'Pairing code must be 6 digits' });
      return;
    }
    const result = pairing.redeem(code);
    if (!result.ok) {
      log.warn(`pairing rejected (${result.reason}) from ${req.ip}`);
      res.status(400).json({ error: result.reason, message: 'Pairing code is invalid or expired' });
      return;
    }
    const account = store.getAccount(result.accountId);
    if (!account) {
      res.status(400).json({ error: 'no_account', message: 'Account no longer exists' });
      return;
    }
    const device = store.addDevice(account.id, deviceName, platform);
    const token = signToken(
      { sub: account.id, role: 'phone', did: device.id, login: account.login },
      store.secret,
      SESSION_TTL_SECONDS,
    );
    const host = req.headers.host ?? `localhost:${opts.port}`;
    const base = host.includes(':') ? host : `${host}:${opts.port}`;
    const body: PairRedeemResult = {
      token,
      account: account as Account,
      deviceId: device.id,
      wsUrl: `ws://${base}/ws`,
      hub: { name: opts.appName, version: opts.version },
    };
    log.info(`paired device "${deviceName}" (${platform}) for ${account.login}`);
    res.json(body);
  });

  app.get('/api/devices', requireAuth, (req: AuthedRequest, res) => {
    res.json({ devices: store.listDevices(req.token!.sub) });
  });

  app.delete('/api/devices/:id', requireAuth, (req: AuthedRequest, res) => {
    const device = store.getDevice(req.params.id);
    if (!device || device.accountId !== req.token!.sub) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    store.revokeDevice(device.id);
    res.json({ ok: true });
  });

  /* ------------------------------ APK / landing ----------------------------- */

  const apkPath = opts.publicDir ? path.join(opts.publicDir, 'app-debug.apk') : '';
  const hasApk = Boolean(apkPath) && fs.existsSync(apkPath);

  app.get('/', (_req, res) => {
    const addrs = localAddresses();
    const apkLink = hasApk ? `<p><a class="btn" href="/download/app-debug.apk">下载 Android 客户端 (APK)</a></p>` : '';
    res.type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${opts.appName}</title>
<style>
 body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f1115;color:#e7e9ee;margin:0;padding:32px;line-height:1.7}
 main{max-width:640px;margin:0 auto}
 h1{font-size:22px;margin:0 0 4px} .sub{color:#8b93a7;font-size:13px;margin-bottom:24px}
 code{background:#1b1f29;padding:2px 6px;border-radius:6px;font-size:13px}
 .btn{display:inline-block;background:#3b82f6;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;margin-top:8px}
 ol{padding-left:20px} li{margin:6px 0}
</style></head>
<body><main>
<h1>${opts.appName}</h1>
<div class="sub">v${opts.version} · 局域网手机扩展坞</div>
${apkLink}
<ol>
  <li>安装手机 App，确保手机与电脑连同一个 Wi-Fi。</li>
  <li>在电脑端登录并生成 6 位配对码。</li>
  <li>手机端输入 <code>${addrs[0]?.address ?? '电脑IP'}:${opts.port}</code> 和配对码即可连接。</li>
</ol>
</main></body></html>`);
  });

  app.get('/download/app-debug.apk', (_req, res) => {
    if (!hasApk) {
      res.status(404).send('APK not bundled with this build.');
      return;
    }
    res.download(apkPath, 'PhoneBridge.apk');
  });

  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  return app;
}
