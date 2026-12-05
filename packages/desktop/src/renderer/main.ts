import type { AddressInfo, BridgeApi, DesktopSettings, DeviceInfo, DiagItem, PairCode } from '../shared/api';
import { BridgeLink, type LinkState, type PeerLite } from './rtc';
import { VirtualCamPump } from './vcam';

declare global {
  interface Window {
    bridge: BridgeApi;
  }
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

const els = {
  brandDot: $('brandDot'),
  pairCode: $('pairCode'),
  pairQr: $<HTMLImageElement>('pairQr'),
  pairUrl: $('pairUrl'),
  pairTtl: $('pairTtl'),
  pairHost: $<HTMLSelectElement>('pairHost'),
  btnCopyUrl: $<HTMLButtonElement>('btnCopyUrl'),
  btnNewCode: $<HTMLButtonElement>('btnNewCode'),
  devices: $<HTMLUListElement>('devices'),
  btnRefreshDevices: $<HTMLButtonElement>('btnRefreshDevices'),
  diagList: $<HTMLUListElement>('diagList'),
  btnDiag: $<HTMLButtonElement>('btnDiag'),
  connBadge: $('connBadge'),
  hubInfo: $('hubInfo'),
  video: $<HTMLVideoElement>('remoteVideo'),
  stageEmpty: $('stageEmpty'),
  hud: $('hud'),
  btnFront: $<HTMLButtonElement>('btnFront'),
  btnBack: $<HTMLButtonElement>('btnBack'),
  btnTorch: $<HTMLButtonElement>('btnTorch'),
  btnMirror: $<HTMLButtonElement>('btnMirror'),
  btnSnapshot: $<HTMLButtonElement>('btnSnapshot'),
  btnFullscreen: $<HTMLButtonElement>('btnFullscreen'),
  dictBadge: $('dictBadge'),
  dictText: $<HTMLTextAreaElement>('dictText'),
  liveText: $('liveText'),
  autoInject: $<HTMLInputElement>('autoInject'),
  autoSubmit: $<HTMLInputElement>('autoSubmit'),
  btnVoiceStart: $<HTMLButtonElement>('btnVoiceStart'),
  btnVoiceStop: $<HTMLButtonElement>('btnVoiceStop'),
  btnInject: $<HTMLButtonElement>('btnInject'),
  btnCopy: $<HTMLButtonElement>('btnCopy'),
  btnClear: $<HTMLButtonElement>('btnClear'),
  audioBadge: $('audioBadge'),
  btnAudioOn: $<HTMLButtonElement>('btnAudioOn'),
  btnAudioOff: $<HTMLButtonElement>('btnAudioOff'),
  pushAudioAuto: $<HTMLInputElement>('pushAudioAuto'),
  micBadge: $('micBadge'),
  micSink: $<HTMLSelectElement>('micSink'),
  btnMicOn: $<HTMLButtonElement>('btnMicOn'),
  btnMicOff: $<HTMLButtonElement>('btnMicOff'),
  btnMicRefresh: $<HTMLButtonElement>('btnMicRefresh'),
  micAuto: $<HTMLInputElement>('micAuto'),
  cableLink: $<HTMLAnchorElement>('cableLink'),
  vcamBadge: $('vcamBadge'),
  btnVcamOn: $<HTMLButtonElement>('btnVcamOn'),
  btnVcamOff: $<HTMLButtonElement>('btnVcamOff'),
  btnVcamInstall: $<HTMLButtonElement>('btnVcamInstall'),
  log: $('log'),
  btnClearLog: $<HTMLButtonElement>('btnClearLog'),
  zoomValue: $('zoomValue'),
  btnZoomIn: $<HTMLButtonElement>('btnZoomIn'),
  btnZoomOut: $<HTMLButtonElement>('btnZoomOut'),
  btnZoomValue: $<HTMLButtonElement>('btnZoomValue'),
};

const state: {
  settings: DesktopSettings;
  pair: PairCode | null;
  phoneConnected: boolean;
  facing: 'front' | 'back';
  torch: boolean;
  addresses: AddressInfo[];
  /** null means "fit the window automatically". */
  manualZoom: number | null;
} = {
  settings: {
    autoInject: true,
    pushSystemAudio: true,
    dictationLanguage: 'zh-CN',
    autoSubmit: false,
    minimizeToTray: true,
    micBridge: false,
    micSinkId: '',
    virtualCam: false,
    uiScale: 0,
    pairHost: '',
  },
  pair: null,
  phoneConnected: false,
  facing: 'front',
  torch: false,
  addresses: [],
  manualZoom: null,
};

/* ---------------------------------- helpers --------------------------------- */

function log(level: 'info' | 'warn' | 'error' | 'ok', message: string): void {
  const line = document.createElement('div');
  if (level === 'error') line.className = 'err';
  if (level === 'ok') line.className = 'ok';
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  line.textContent = `${time}  ${message}`;
  els.log.appendChild(line);
  while (els.log.childElementCount > 400) els.log.removeChild(els.log.firstChild!);
  els.log.scrollTop = els.log.scrollHeight;
}

function setBadge(el: HTMLElement, text: string, kind: 'on' | 'off' | 'warn'): void {
  el.textContent = text;
  el.className = `badge ${kind}`;
}

function setConnBadge(text: string, kind: 'on' | 'off' | 'warn'): void {
  setBadge(els.connBadge, text, kind);
  els.brandDot.classList.toggle('on', kind === 'on');
}

/* ------------------------------------ zoom ---------------------------------- */

/**
 * The UI is scaled with Electron's zoom factor rather than CSS transforms so
 * that layout, media queries and scrollbars all stay correct.
 *
 * `innerWidth * currentZoom` is the window width in CSS pixels *at 100%*, which
 * is what we want to fit against — using devicePixelRatio would double-count
 * the OS display scaling and make everything larger on a 125%/150% laptop.
 */
const BASE_WIDTH_PX = 1320;
const BASE_HEIGHT_PX = 840;
const MIN_ZOOM = 0.55;
const MAX_ZOOM = 1.4;

function autoZoomFactor(): number {
  const logicalW = window.innerWidth * currentZoom;
  const logicalH = window.innerHeight * currentZoom;
  const factor = Math.min(logicalW / BASE_WIDTH_PX, logicalH / BASE_HEIGHT_PX);
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(factor * 20) / 20));
}

function paintZoom(factor: number): void {
  els.zoomValue.textContent = `${Math.round(factor * 100)}%`;
}

async function applyZoom(factor: number, remember: boolean): Promise<void> {
  const applied = await window.bridge.window.setZoom(factor);
  currentZoom = applied;
  paintZoom(applied);
  if (remember) {
    state.manualZoom = applied;
    await persist({ uiScale: applied });
  }
}

async function resetZoom(): Promise<void> {
  state.manualZoom = null;
  await persist({ uiScale: 0 });
  await applyZoom(autoZoomFactor(), false);
}

function bindZoom(): void {
  els.btnZoomIn.onclick = () => void applyZoom(Math.min(MAX_ZOOM, currentZoom + 0.1), true);
  els.btnZoomOut.onclick = () => void applyZoom(Math.max(MIN_ZOOM, currentZoom - 0.1), true);
  els.btnZoomValue.onclick = () => void resetZoom();

  // Ctrl/Cmd + wheel zooms; a plain wheel scrolls whatever is under the cursor.
  window.addEventListener(
    'wheel',
    (ev) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      const step = ev.deltaY > 0 ? -0.05 : 0.05;
      void applyZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, currentZoom + step)), true);
    },
    { passive: false },
  );

  // Ctrl + / Ctrl - / Ctrl 0 keyboard equivalents.
  window.addEventListener('keydown', (ev) => {
    if (!ev.ctrlKey && !ev.metaKey) return;
    if (ev.key === '=' || ev.key === '+') {
      ev.preventDefault();
      void applyZoom(Math.min(MAX_ZOOM, currentZoom + 0.1), true);
    } else if (ev.key === '-') {
      ev.preventDefault();
      void applyZoom(Math.max(MIN_ZOOM, currentZoom - 0.1), true);
    } else if (ev.key === '0') {
      ev.preventDefault();
      void resetZoom();
    }
  });

  let resizeTimer: number | null = null;
  window.addEventListener('resize', () => {
    if (state.manualZoom !== null) return;
    if (resizeTimer) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      if (state.manualZoom === null) void applyZoom(autoZoomFactor(), false);
    }, 160);
  });
}

let currentZoom = 1;

/* ------------------------------- virtual camera ----------------------------- */

const vcamPump = new VirtualCamPump(els.video, (text, ok) => {
  setBadge(els.vcamBadge, text, ok ? 'on' : 'off');
});

/* ----------------------------------- link ---------------------------------- */

const link = new BridgeLink({
  onState: (s: LinkState, detail?: string) => {
    if (s === 'connected') {
      setConnBadge('已连接', 'on');
    } else if (s === 'signaling' || s === 'connecting') {
      setConnBadge('协商中', 'warn');
    } else if (s === 'failed') {
      setConnBadge('连接失败', 'off');
      log('error', 'WebRTC 连接失败，请先点左侧「开始检查」');
    } else {
      setConnBadge('等待手机', 'off');
    }
    if (detail) log('warn', `状态: ${s} (${detail})`);
  },
  onPeers: (peers: PeerLite[]) => {
    const phone = peers.find((p) => p.role === 'phone');
    setPhoneState(Boolean(phone));
  },
  onPhoneStream: (stream) => {
    if (!stream) {
      els.video.srcObject = null;
      els.video.classList.remove('visible');
      els.stageEmpty.classList.remove('hidden');
      els.hud.textContent = '';
      vcamPump.stop();
      return;
    }
    els.video.srcObject = stream;
    els.video.classList.add('visible');
    els.stageEmpty.classList.add('hidden');
    void els.video.play().catch(() => undefined);
    if (state.settings.virtualCam) vcamPump.start();
  },
  onPhoneAudio: (stream) => {
    phoneAudio.stream = stream;
    void applyMicRoute();
  },
  onData: (msg) => handleData(msg),
  onStats: (s) => {
    els.hud.textContent = `${s.width}×${s.height}  ${s.codec}  ${s.kbps} kbps  RTT ${s.rttMs}ms`;
  },
  onLog: (level, message) => log(level, message),
});

/* ------------------------------- phone microphone --------------------------- */

/**
 * Windows gives user-mode apps no way to invent an audio device — that needs a
 * signed kernel driver. The workable trick is a virtual cable: the user installs
 * the free VB-CABLE, we play the phone mic into "CABLE Input", and every app
 * that records from "CABLE Output" hears the phone. We install and register
 * nothing ourselves, and the audio never reaches the speakers (no feedback).
 */
const phoneAudio: { stream: MediaStream | null; el: HTMLAudioElement; active: boolean } = {
  stream: null,
  el: new Audio(),
  active: false,
};

phoneAudio.el.autoplay = true;
phoneAudio.el.volume = 1;

async function refreshAudioOutputs(): Promise<void> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    const previous = state.settings.micSinkId || els.micSink.value;
    els.micSink.innerHTML = '';
    if (!outputs.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '没有可用的输出设备（先装 VB-CABLE）';
      els.micSink.appendChild(opt);
      return;
    }
    for (const device of outputs) {
      const opt = document.createElement('option');
      opt.value = device.deviceId;
      opt.textContent = device.label || '未命名输出设备';
      els.micSink.appendChild(opt);
    }
    const cable = outputs.find((d) => /cable input/i.test(d.label));
    els.micSink.value = previous || cable?.deviceId || outputs[0].deviceId;
  } catch (err) {
    log('warn', `枚举音频设备失败: ${(err as Error).message}`);
  }
}

async function applyMicRoute(): Promise<void> {
  const sinkId = state.settings.micSinkId || els.micSink.value;
  if (!state.settings.micBridge || !sinkId || !phoneAudio.stream) {
    stopMicRoute();
    return;
  }
  try {
    phoneAudio.el.srcObject = phoneAudio.stream;
    // setSinkId is the whole trick: route the element to the virtual cable
    // instead of the default speakers.
    await (phoneAudio.el as HTMLAudioElement & { setSinkId(id: string): Promise<void> }).setSinkId(sinkId);
    await phoneAudio.el.play().catch(() => undefined);
    phoneAudio.active = true;
    setBadge(els.micBadge, '已接入', 'on');
    const label = els.micSink.selectedOptions[0]?.textContent ?? '虚拟声卡';
    log('ok', `手机麦克风已接入「${label}」，其他软件从 CABLE Output 录音即可`);
  } catch (err) {
    phoneAudio.active = false;
    setBadge(els.micBadge, '失败', 'warn');
    log('error', `接入虚拟声卡失败: ${(err as Error).message}`);
  }
}

function stopMicRoute(): void {
  if (!phoneAudio.active && !phoneAudio.el.srcObject) return;
  phoneAudio.el.pause();
  phoneAudio.el.srcObject = null;
  phoneAudio.active = false;
  setBadge(els.micBadge, '未启用', 'off');
}

function setPhoneState(connected: boolean): void {
  if (state.phoneConnected === connected) return;
  state.phoneConnected = connected;
  setBadge(els.dictBadge, connected ? '手机已连接' : '手机未连接', connected ? 'on' : 'off');
  els.btnVoiceStart.disabled = !connected;
  els.btnVoiceStop.disabled = !connected;
  els.btnFront.disabled = !connected;
  els.btnBack.disabled = !connected;
  els.btnTorch.disabled = !connected;
  els.btnSnapshot.disabled = !connected;
  if (!connected) {
    setBadge(els.audioBadge, '未推送', 'off');
    phoneAudio.stream = null;
    stopMicRoute();
  }
  if (connected) {
    void loadDevices();
    void refreshAudioOutputs();
    if (state.settings.pushSystemAudio) void enableAudio();
    if (state.settings.micBridge) void applyMicRoute();
  }
}

function handleData(msg: Record<string, unknown>): void {
  switch (msg.type) {
    case 'stt': {
      const text = String(msg.text ?? '').trim();
      const final = Boolean(msg.final);
      if (!final) {
        els.liveText.textContent = text;
        return;
      }
      els.liveText.textContent = '';
      if (!text) return;
      const current = els.dictText.value;
      els.dictText.value = current ? `${current}${/[。！？，、；：,.!?;:]$/.test(current) ? '' : ' '}${text}` : text;
      els.dictText.scrollTop = els.dictText.scrollHeight;
      if (state.settings.autoInject) {
        void window.bridge.input.type(text).then((r) => {
          if (!r.ok) log('error', `输入失败: ${r.error ?? 'unknown'}`);
        });
      }
      break;
    }
    case 'camera': {
      const facing = String(msg.facing ?? 'front') as 'front' | 'back';
      state.facing = facing;
      state.torch = Boolean(msg.torch);
      els.btnFront.classList.toggle('active', facing === 'front');
      els.btnBack.classList.toggle('active', facing === 'back');
      els.btnTorch.classList.toggle('active', state.torch);
      break;
    }
    case 'hello': {
      log('ok', `手机端已就绪：${String(msg.device ?? 'Android')} / v${String(msg.appVersion ?? '?')}`);
      break;
    }
    default:
      break;
  }
}

async function enableAudio(): Promise<void> {
  if (!state.phoneConnected) {
    log('warn', '手机还没连上，先连接再推送声音');
    return;
  }
  const ok = await link.setAudioEnabled(true);
  setBadge(els.audioBadge, ok ? '推送中' : '未推送', ok ? 'on' : 'off');
}

/* ---------------------------------- pairing -------------------------------- */

function renderAddresses(list: AddressInfo[], selected: string): void {
  els.pairHost.innerHTML = '';
  const visible = list.filter((a) => a.kind !== 'other');
  if (!visible.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '未检测到局域网地址';
    els.pairHost.appendChild(opt);
    return;
  }
  for (const addr of visible) {
    const opt = document.createElement('option');
    opt.value = addr.address;
    const hint = addr.kind === 'lan' ? '' : addr.kind === 'vpn' ? '（VPN，手机可能连不上）' : '（虚拟网卡，手机连不上）';
    opt.textContent = `${addr.iface} · ${addr.address}${hint}`;
    els.pairHost.appendChild(opt);
  }
  if (selected) els.pairHost.value = selected;
}

async function refreshPairCode(host?: string): Promise<void> {
  try {
    const pair = await window.bridge.pair.code(host);
    state.pair = pair;
    els.pairCode.textContent = pair.code;
    els.pairQr.src = pair.qrDataUrl;
    els.pairUrl.textContent = `${pair.host}:${pair.port}`;
    if (pair.host) els.pairHost.value = pair.host;
    startCountdown();
  } catch (err) {
    log('error', `生成配对码失败: ${(err as Error).message}`);
  }
}

let countdownTimer: number | null = null;
function startCountdown(): void {
  if (countdownTimer) window.clearInterval(countdownTimer);
  countdownTimer = window.setInterval(() => {
    if (!state.pair) return;
    const left = Math.max(0, state.pair.expiresAt - Date.now());
    const mm = String(Math.floor(left / 60000)).padStart(2, '0');
    const ss = String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
    els.pairTtl.textContent = left > 0 ? `${mm}:${ss}` : '已过期';
    if (left <= 0 && countdownTimer) {
      window.clearInterval(countdownTimer);
      countdownTimer = null;
      els.pairCode.textContent = '------';
    }
  }, 500);
}

async function loadDevices(): Promise<void> {
  try {
    const devices = await window.bridge.devices.list();
    els.devices.innerHTML = '';
    if (devices.length === 0) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = '暂无已配对设备';
      els.devices.appendChild(li);
      return;
    }
    for (const d of devices as DeviceInfo[]) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = d.name;
      const meta = document.createElement('span');
      meta.className = 'muted small';
      meta.textContent = d.platform;
      const revoke = document.createElement('button');
      revoke.className = 'revoke';
      revoke.textContent = '解除';
      revoke.onclick = async () => {
        await window.bridge.devices.revoke(d.id);
        log('info', `已解除设备「${d.name}」`);
        void loadDevices();
      };
      li.append(name, meta, revoke);
      els.devices.appendChild(li);
    }
  } catch (err) {
    log('error', `读取设备列表失败: ${(err as Error).message}`);
  }
}

/* --------------------------------- diagnostics ----------------------------- */

const MARKS: Record<DiagItem['level'], string> = { ok: '✓', warn: '!', fail: '✕', info: 'i' };

function renderDiag(items: DiagItem[]): void {
  els.diagList.innerHTML = '';
  for (const item of items) {
    const li = document.createElement('li');
    li.className = item.level;
    const mark = document.createElement('span');
    mark.className = 'mark';
    mark.textContent = MARKS[item.level];
    const body = document.createElement('div');
    body.className = 'diag-body';
    const title = document.createElement('span');
    title.className = 'diag-title';
    title.textContent = item.title;
    const detail = document.createElement('span');
    detail.className = 'diag-detail';
    detail.textContent = item.detail;
    body.append(title, detail);
    if (item.fix) {
      const btn = document.createElement('button');
      btn.className = 'primary fix-btn';
      btn.textContent =
        item.fix === 'open-firewall'
          ? '一键放行防火墙'
          : item.fix === 'install-vcam'
            ? '注册虚拟摄像头'
            : item.fix === 'install-cable'
              ? '一键安装虚拟声卡'
              : '打开';
      btn.onclick = async () => {
        btn.disabled = true;
        const res = await window.bridge.diag.fix(item.fix!);
        log(res.ok ? 'ok' : 'error', res.message);
        btn.disabled = false;
        void runDiag();
      };
      body.appendChild(btn);
    }
    li.append(mark, body);
    els.diagList.appendChild(li);
  }
}

/** Renderer-side checks the main process cannot see. */
async function extraChecks(): Promise<DiagItem[]> {
  const items: DiagItem[] = [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    const hasCable = outputs.some((d) => /cable/i.test(d.label));
    items.push({
      id: 'cable',
      title: '虚拟声卡 (VB-CABLE)',
      level: hasCable ? 'ok' : 'warn',
      detail: hasCable
        ? '检测到 CABLE 设备，手机麦克风可以接入系统'
        : '没有检测到 CABLE 设备。点右侧按钮自动下载官方驱动包并安装（约 1.3 MB，装完需重启）。',
      fix: hasCable ? undefined : 'install-cable',
    });
  } catch (err) {
    items.push({ id: 'cable', title: '虚拟声卡', level: 'info', detail: `无法枚举音频设备: ${(err as Error).message}` });
  }
  items.push({
    id: 'phone',
    title: '手机连接',
    level: state.phoneConnected ? 'ok' : 'warn',
    detail: state.phoneConnected ? '手机已连上并正在传输' : '手机还没连上。若手机显示已配对，多半是电脑防火墙拦了入站连接。',
  });
  return items;
}

async function runDiag(): Promise<void> {
  els.btnDiag.disabled = true;
  try {
    const report = await window.bridge.diag.run();
    const extras = await extraChecks();
    renderDiag([...report.items, ...extras]);
    const bad = [...report.items, ...extras].filter((i) => i.level === 'fail' || i.level === 'warn').length;
    log(bad ? 'warn' : 'ok', bad ? `自检完成，${bad} 项需要处理` : '自检完成，全部正常');
  } catch (err) {
    log('error', `自检失败: ${(err as Error).message}`);
  } finally {
    els.btnDiag.disabled = false;
  }
}

/* ---------------------------------- wiring --------------------------------- */

function bindUi(): void {
  els.btnNewCode.onclick = () => void refreshPairCode(els.pairHost.value);
  els.pairHost.onchange = () => void refreshPairCode(els.pairHost.value);
  els.btnCopyUrl.onclick = async () => {
    await window.bridge.input.copy(els.pairUrl.textContent ?? '');
    log('info', `已复制地址 ${els.pairUrl.textContent}`);
  };
  els.btnRefreshDevices.onclick = () => void loadDevices();
  els.btnDiag.onclick = () => void runDiag();

  els.autoInject.onchange = () => void persist({ autoInject: els.autoInject.checked });
  els.autoSubmit.onchange = () => void persist({ autoSubmit: els.autoSubmit.checked });
  els.pushAudioAuto.onchange = () => void persist({ pushSystemAudio: els.pushAudioAuto.checked });

  els.btnFront.onclick = () => link.sendControl('camera.facing', 'front');
  els.btnBack.onclick = () => link.sendControl('camera.facing', 'back');
  els.btnTorch.onclick = () => link.sendControl('torch', !state.torch);
  els.btnMirror.onclick = () => {
    els.video.classList.toggle('mirrored');
    els.btnMirror.classList.toggle('active', els.video.classList.contains('mirrored'));
  };
  els.btnSnapshot.onclick = snapshot;
  els.btnFullscreen.onclick = () => {
    const stage = document.querySelector('.stage');
    if (document.fullscreenElement) void document.exitFullscreen();
    else void stage?.requestFullscreen?.();
  };

  els.btnVoiceStart.onclick = () => {
    link.sendControl('voice.start');
    log('info', '已请求手机开始听写');
  };
  els.btnVoiceStop.onclick = () => link.sendControl('voice.stop');

  els.btnInject.onclick = async () => {
    const text = els.dictText.value.trim();
    if (!text) return;
    const res = await window.bridge.input.type(text);
    log(res.ok ? 'ok' : 'error', res.ok ? '已输入到当前窗口' : `输入失败: ${res.error}`);
  };
  els.btnCopy.onclick = async () => {
    await window.bridge.input.copy(els.dictText.value);
    log('info', '已复制到剪贴板');
  };
  els.btnClear.onclick = () => {
    els.dictText.value = '';
    els.liveText.textContent = '';
  };

  els.btnAudioOn.onclick = () => void enableAudio();
  els.btnAudioOff.onclick = async () => {
    await link.setAudioEnabled(false);
    setBadge(els.audioBadge, '未推送', 'off');
  };

  els.btnMicOn.onclick = async () => {
    const sinkId = els.micSink.value;
    if (!sinkId) {
      log('warn', '没有可用的输出设备，请先安装 VB-CABLE');
      return;
    }
    state.settings = await persist({ micBridge: true, micSinkId: sinkId });
    await applyMicRoute();
  };
  els.btnMicOff.onclick = async () => {
    state.settings = await persist({ micBridge: false });
    stopMicRoute();
  };
  els.btnMicRefresh.onclick = () => void refreshAudioOutputs();
  els.micAuto.onchange = async () => {
    if (!els.micAuto.checked) {
      await persist({ micBridge: false });
      stopMicRoute();
      return;
    }
    const sinkId = els.micSink.value || state.settings.micSinkId;
    await persist({ micBridge: true, micSinkId: sinkId });
    await applyMicRoute();
  };
  els.micSink.onchange = () => {
    if (state.settings.micBridge) {
      void persist({ micSinkId: els.micSink.value }).then((next) => {
        state.settings = next;
        void applyMicRoute();
      });
    }
  };
  els.cableLink.onclick = (ev) => {
    ev.preventDefault();
    void window.bridge.shell.open('https://vb-audio.com/Cable/');
  };

  els.btnVcamOn.onclick = async () => {
    if (!els.video.srcObject) {
      log('warn', '手机还没连上，先让画面出来再启用虚拟摄像头');
      return;
    }
    await persist({ virtualCam: true });
    vcamPump.start();
    log('ok', '虚拟摄像头已启用，其他软件里选「PhoneBridge Camera」');
  };
  els.btnVcamOff.onclick = async () => {
    vcamPump.stop();
    await persist({ virtualCam: false });
  };
  els.btnVcamInstall.onclick = async () => {
    const res = await window.bridge.diag.fix('install-vcam');
    log(res.ok ? 'ok' : 'error', res.message);
    void runDiag();
  };

  els.btnClearLog.onclick = () => {
    els.log.innerHTML = '';
  };

  window.bridge.onHubEvent((ev) => {
    if (ev.type === 'peer.joined') void loadDevices();
    if (ev.type === 'fatal') log('error', `主进程异常: ${String(ev.payload)}`);
  });
}

async function persist(patch: Partial<DesktopSettings>): Promise<DesktopSettings> {
  state.settings = await window.bridge.settings.set(patch);
  return state.settings;
}

function snapshot(): void {
  const video = els.video;
  if (!video.videoWidth) return;
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  if (video.classList.contains('mirrored')) {
    ctx.translate(canvas.width, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(video, 0, 0);
  canvas.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `phonebridge-${Date.now()}.png`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    log('ok', '截图已保存到下载目录');
  }, 'image/png');
}

async function main(): Promise<void> {
  bindUi();
  bindZoom();

  const info = await window.bridge.info();
  state.addresses = info.addresses;
  els.hubInfo.textContent = `${info.localAddress}:${info.port}`;
  renderAddresses(info.addresses, info.localAddress);

  state.settings = await window.bridge.settings.get();
  els.autoInject.checked = state.settings.autoInject;
  els.autoSubmit.checked = state.settings.autoSubmit;
  els.pushAudioAuto.checked = state.settings.pushSystemAudio;
  els.micAuto.checked = state.settings.micBridge;
  els.vcamBadge.textContent = state.settings.virtualCam ? '等待手机' : '未启用';

  // Restore the saved zoom, or fit the window on first launch.
  if (state.settings.uiScale > 0) {
    state.manualZoom = state.settings.uiScale;
    await applyZoom(state.settings.uiScale, false);
  } else {
    await applyZoom(autoZoomFactor(), false);
  }
  currentZoom = await window.bridge.window.getZoom();
  paintZoom(currentZoom);

  // No sign-in: the hub always hands out the local account.
  const session = await window.bridge.auth.ensure();
  if (!session.token) {
    log('error', '无法创建本地会话，中枢可能没有启动');
    return;
  }

  link.connect(info.port, session.token);
  await refreshPairCode(state.settings.pairHost || info.localAddress);
  await loadDevices();
  void refreshAudioOutputs();
  setPhoneState(false);

  log('ok', `中枢已启动（完全离线）· 手机访问 ${info.localAddress}:${info.port}`);
  if (info.localAddress.startsWith('127.')) {
    log('warn', '没有找到局域网地址，请确认电脑已连上 Wi-Fi 或有线网络');
  }

  // Run the self-check once so problems are visible immediately.
  void runDiag();
}

void main();

window.addEventListener('beforeunload', () => link.destroy());
