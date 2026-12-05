#!/usr/bin/env node
/**
 * End-to-end smoke test for the LAN hub.
 * Boots the hub, signs in (local mode), issues a pairing code, redeems it from a
 * simulated phone, then checks WebSocket auth, peer discovery and signaling relay.
 *
 *   node scripts/e2e-hub.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const PORT = Number(process.env.E2E_PORT ?? 18787);
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'phonebridge-e2e-'));
const base = `http://127.0.0.1:${PORT}`;

let passed = 0;
function check(name, condition, extra = '') {
  if (condition) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    console.error(`  \x1b[31m✗ ${name}\x1b[0m ${extra}`);
    process.exitCode = 1;
    throw new Error(`assertion failed: ${name}`);
  }
}

const server = spawn(process.execPath, [path.resolve('packages/server/dist/standalone.js')], {
  env: { ...process.env, PHONEBRIDGE_PORT: String(PORT), PHONEBRIDGE_DATA_DIR: dataDir, PHONEBRIDGE_MDNS: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (b) => process.env.E2E_VERBOSE && process.stdout.write(`[hub] ${b}`));
server.stderr.on('data', (b) => process.stderr.write(`[hub:err] ${b}`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHub() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error('hub did not start');
}

function connect(token, name, platform) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${encodeURIComponent(token)}&name=${name}&platform=${platform}`);
    const inbox = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const idx = waiters.findIndex((w) => w.match(msg));
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1);
        w.resolve(msg);
      } else {
        inbox.push(msg);
      }
    });
    ws.on('open', () =>
      resolve({
        ws,
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitFor(match, timeout = 4000) {
          const hit = inbox.findIndex(match);
          if (hit >= 0) return Promise.resolve(inbox.splice(hit, 1)[0]);
          return new Promise((res, rej) => {
            const entry = { match, resolve: res };
            waiters.push(entry);
            setTimeout(() => rej(new Error('timeout waiting for message')), timeout);
          });
        },
      }),
    );
    ws.on('error', reject);
  });
}

try {
  console.log('\nPhoneBridge hub e2e');
  await waitForHub();
  check('hub is up', true);

  const health = await (await fetch(`${base}/api/health`)).json();
  check('health payload', health.ok === true && typeof health.version === 'string');

  const info = await (await fetch(`${base}/api/info`)).json();
  check('info exposes LAN address', Array.isArray(info.addresses) && info.wsPath === '/ws');

  const auth = await (await fetch(`${base}/api/auth/local`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  check('local sign-in returns a token', typeof auth.token === 'string' && auth.token.split('.').length === 3);

  const me = await (await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${auth.token}` } })).json();
  check('bearer token resolves the account', me.account?.login === 'local');

  const noAuth = await fetch(`${base}/api/pair/code`);
  check('pairing code requires auth', noAuth.status === 401);

  const pair = await (await fetch(`${base}/api/pair/code`, { headers: { Authorization: `Bearer ${auth.token}` } })).json();
  check('pairing code is 6 digits', /^\d{6}$/.test(pair.code), pair.code);

  const badRedeem = await fetch(`${base}/api/pair/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: '000000' }),
  });
  check('wrong pairing code is rejected', badRedeem.status === 400);

  const redeem = await fetch(`${base}/api/pair/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pair.code, deviceName: 'Pixel e2e', platform: 'android' }),
  });
  const device = await redeem.json();
  check('pairing code redeems into a device token', redeem.ok && typeof device.token === 'string' && device.account.login === 'local');
  check('device id returned', typeof device.deviceId === 'string');

  const reused = await fetch(`${base}/api/pair/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pair.code, deviceName: 'again' }),
  });
  check('pairing code is single use', reused.status === 400);

  const devices = await (await fetch(`${base}/api/devices`, { headers: { Authorization: `Bearer ${auth.token}` } })).json();
  check('device list contains the phone', devices.devices.some((d) => d.name === 'Pixel e2e'));

  const unauthorized = await new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=garbage`);
    ws.on('close', (code) => resolve(code));
    ws.on('error', () => undefined);
    setTimeout(() => resolve(-1), 3000);
  });
  check('websocket rejects bad tokens', unauthorized === 4401, String(unauthorized));

  const desktop = await connect(auth.token, 'Desktop', 'windows');
  const hello = await desktop.waitFor((m) => m.type === 'hello.ok');
  check('desktop handshake', hello.role === 'desktop' && typeof hello.peerId === 'string');

  const phone = await connect(device.token, 'Pixel e2e', 'android');
  const phoneHello = await phone.waitFor((m) => m.type === 'hello.ok');
  check('phone handshake', phoneHello.role === 'phone');

  const joined = await desktop.waitFor((m) => m.type === 'peer.joined' && m.peer.role === 'phone');
  check('desktop is notified about the phone', joined.peer.name === 'Pixel e2e');

  phone.send({ type: 'signal', to: hello.peerId, kind: 'answer', payload: { type: 'answer', sdp: 'v=0' } });
  const relayed = await desktop.waitFor((m) => m.type === 'signal' && m.kind === 'answer');
  check('sdp relayed phone → desktop', relayed.from === phoneHello.peerId && relayed.payload.sdp === 'v=0');

  desktop.send({ type: 'control', to: phoneHello.peerId, action: 'camera.facing', value: 'back' });
  const control = await phone.waitFor((m) => m.type === 'control' && m.action === 'camera.facing');
  check('control relayed desktop → phone', control.value === 'back');

  const stranger = await (await fetch(`${base}/api/auth/local`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"x"}' })).json();
  check('second account shares the local account id', stranger.account.id === auth.account.id);

  /* ---------------------------- pairing QR landing ------------------------- */
  const landing = await fetch(`${base}/pair?code=123456&host=192.168.1.9%3A8787`);
  const landingHtml = await landing.text();
  check('pair landing page renders', landing.ok && landingHtml.includes('123456'));
  check('pair landing page hands off to the app', landingHtml.includes('phonebridge://pair'));

  /* ------------------------------- unpairing ------------------------------- */
  const closeCode = new Promise((resolve) => {
    phone.ws.on('close', (code) => resolve(code));
    setTimeout(() => resolve(-1), 4000);
  });
  const revoke = await fetch(`${base}/api/devices/${device.deviceId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  check('unpair returns ok', revoke.ok);
  check('unpairing drops the live phone socket', (await closeCode) === 4403);

  const after = await (await fetch(`${base}/api/devices`, { headers: { Authorization: `Bearer ${auth.token}` } })).json();
  check('unpaired device disappears from the list', !after.devices.some((d) => d.id === device.deviceId));

  const rejected = await new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${encodeURIComponent(device.token)}`);
    ws.on('close', (code) => resolve(code));
    ws.on('error', () => undefined);
    setTimeout(() => resolve(-1), 3000);
  });
  check('revoked token can no longer connect', rejected === 4403);

  const left = await desktop.waitFor((m) => m.type === 'peer.left');
  check('desktop sees the phone leave', left.peer.peerId === phoneHello.peerId);

  desktop.ws.close();
  console.log(`\n\x1b[32m${passed} checks passed\x1b[0m\n`);
} catch (err) {
  console.error(`\n\x1b[31mFAILED\x1b[0m ${err.message}\n`);
  process.exitCode = 1;
} finally {
  server.kill();
  await sleep(300);
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
