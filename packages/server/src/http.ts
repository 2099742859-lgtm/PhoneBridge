import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Account, AuthResult, PairRedeemResult } from './protocol';
import { SESSION_TTL_SECONDS } from './config';
import { signToken, verifyToken, type TokenPayload } from './auth';
import { PairingService } from './pairing';
import { Store } from './store';
import { localAddresses } from './discovery';
import { Logger } from './logger';

export interface HttpOptions {
  appName: string;
  version: string;
  port: number;
  publicDir: string;
  dataDir: string;
  /** Called after a device is unpaired so live sockets can be dropped. */
  onDeviceRevoked?: (deviceId: string) => void;
}

interface AuthedRequest extends Request {
  token?: TokenPayload;
}

/**
 * Escapes text that is interpolated into the inline HTML pages below.
 *
 * The `/pair` page echoes `?host=` straight back, so a crafted link
 * (`/pair?code=123456&host="><script>...`) used to execute script on the hub's
 * own origin. Nothing in these pages is trusted input: the pairing code is
 * digits-only today, but escaping keeps that true if the format ever changes.
 */
function esc(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

  /**
   * Desktop-only endpoints. A paired phone holds a valid token for the same
   * local account, so `requireAuth` alone lets the phone mint pairing codes for
   * extra devices and unpair other devices — powers only the PC should have.
   */
  const requireDesktop = (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (req.token?.role !== 'desktop') {
      res.status(403).json({ error: 'desktop_only', message: 'This action is reserved for the desktop app' });
      return;
    }
    next();
  };

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, name: opts.appName, version: opts.version, offline: true });
  });

  app.get('/api/info', (_req, res) => {
    res.json({
      name: opts.appName,
      version: opts.version,
      port: opts.port,
      hostname: os.hostname(),
      addresses: localAddresses(),
      wsPath: '/ws',
    });
  });

  /* -------------------------------- identity -------------------------------- */

  /**
   * PhoneBridge runs entirely on the local network, so there is nothing to log
   * into. This endpoint hands out (and re-hands out) the single local account
   * and signs a JWT with the machine-local secret. Calling it repeatedly is
   * safe and idempotent.
   */
  app.post('/api/auth/session', (req, res) => {
    const label = String(req.body?.name ?? '本机用户').slice(0, 40) || '本机用户';
    const account = store.upsertAccount({ login: 'local', name: label, provider: 'local', providerId: 'local' });
    const token = signToken({ sub: account.id, role: 'desktop', login: account.login }, store.secret, SESSION_TTL_SECONDS);
    const body: AuthResult = { token, account, expiresIn: SESSION_TTL_SECONDS };
    res.json(body);
  });

  /** Kept as an alias so older builds keep working after upgrading. */
  app.post('/api/auth/local', (req, res) => {
    const label = String(req.body?.name ?? '本机用户').slice(0, 40) || '本机用户';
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

  app.get('/api/pair/code', requireAuth, requireDesktop, (req: AuthedRequest, res) => {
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
    log.info(`paired device "${deviceName}" (${platform})`);
    res.json(body);
  });

  app.get('/api/devices', requireAuth, requireDesktop, (req: AuthedRequest, res) => {
    res.json({ devices: store.listDevices(req.token!.sub) });
  });

  app.delete('/api/devices/:id', requireAuth, requireDesktop, (req: AuthedRequest, res) => {
    const device = store.getDevice(req.params.id);
    if (!device || device.accountId !== req.token!.sub) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    store.revokeDevice(device.id);
    // Marking the record is not enough: the phone is still holding a valid JWT
    // and an open socket, so it has to be dropped explicitly.
    opts.onDeviceRevoked?.(device.id);
    log.info(`unpaired device "${device.name}" (${device.platform})`);
    res.json({ ok: true });
  });

  /* ------------------------------- pair landing ----------------------------- */

  /**
   * Target of the pairing QR code. A custom `phonebridge://` URI is invisible to
   * WeChat / the system camera / most scanner apps, so the QR points at a plain
   * HTTP URL instead. This page shows the code and hands off to the app when it
   * is installed, which makes "scan and connect" work with any scanner.
   */
  app.get('/pair', (req, res) => {
    const code = String(req.query.code ?? '').replace(/\D/g, '').slice(0, 6);
    const host = String(req.query.host ?? req.headers.host ?? `127.0.0.1:${opts.port}`).slice(0, 80);
    const appLink = `phonebridge://pair?host=${encodeURIComponent(host.split(':')[0])}&port=${opts.port}&code=${code}`;
    res.type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>配对 ${esc(opts.appName)}</title>
<style>
 body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0a0a0b;color:#f4f4f5;margin:0;padding:28px;line-height:1.7;text-align:center}
 h1{font-size:20px;margin:0 0 6px} .sub{color:#8a8a92;font-size:13px;margin-bottom:22px}
 .code{font-family:ui-monospace,Consolas,monospace;font-size:40px;letter-spacing:8px;font-weight:700;color:#fff;
       background:#000;border:1px dashed #3c3c43;border-radius:14px;padding:18px 10px;margin:0 auto 20px;max-width:340px}
 .btn{display:inline-block;background:#fff;color:#0a0a0b;text-decoration:none;padding:13px 26px;border-radius:12px;font-weight:600;font-size:15px}
 .tip{color:#8a8a92;font-size:12.5px;margin-top:18px}
 code{background:#1c1c1f;padding:2px 6px;border-radius:6px;border:1px solid #2a2a2e}
</style></head>
<body>
<h1>${esc(opts.appName)} 配对</h1>
<div class="sub">手机与电脑需连同一个 Wi-Fi</div>
<div class="code">${esc(code || '------')}</div>
<p><a class="btn" href="${esc(appLink)}">打开 App 并自动填入</a></p>
<p class="tip">没有自动跳转？在 App 里手动输入地址 <code>${esc(host)}</code> 和上面的配对码。<br>
配对码 5 分钟内有效，只能用一次。</p>
<script>setTimeout(function(){location.href=${JSON.stringify(appLink)}},900)</script>
</body></html>`);
  });

  /* ------------------------------ APK / landing ----------------------------- */

  const apkCandidates = opts.publicDir
    ? ['PhoneBridge.apk', 'app-release.apk', 'app-debug.apk'].map((name) => path.join(opts.publicDir, name))
    : [];
  const apkPath = apkCandidates.find((candidate) => fs.existsSync(candidate)) ?? '';

  app.get('/', (_req, res) => {
    const addrs = localAddresses();
    const apkLink = apkPath ? `<p><a class="btn" href="/download/app.apk">下载 Android 客户端 (APK)</a></p>` : '';
    res.type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${opts.appName}</title>
<style>
 body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0a0a0b;color:#f4f4f5;margin:0;padding:32px;line-height:1.7}
 main{max-width:640px;margin:0 auto}
 h1{font-size:22px;margin:0 0 4px} .sub{color:#8a8a92;font-size:13px;margin-bottom:24px}
 code{background:#1c1c1f;padding:2px 6px;border-radius:6px;font-size:13px;border:1px solid #2a2a2e}
 .btn{display:inline-block;background:#fff;color:#0a0a0b;text-decoration:none;padding:10px 18px;border-radius:10px;margin-top:8px;font-weight:600}
 ol{padding-left:20px} li{margin:6px 0}
</style></head>
<body><main>
<h1>${opts.appName}</h1>
<div class="sub">v${opts.version} · 局域网手机扩展坞 · 完全离线</div>
${apkLink}
<ol>
  <li>安装手机 App，确保手机与电脑连同一个 Wi-Fi。</li>
  <li>电脑端会直接显示 6 位配对码，无需登录。</li>
  <li>手机端输入 <code>${addrs[0]?.address ?? '电脑IP'}:${opts.port}</code> 和配对码即可连接。</li>
</ol>
</main></body></html>`);
  });

  app.get('/download/app.apk', (_req, res) => {
    if (!apkPath) {
      res.status(404).send('APK not bundled with this build.');
      return;
    }
    res.download(apkPath, 'PhoneBridge.apk');
  });

  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  return app;
}
