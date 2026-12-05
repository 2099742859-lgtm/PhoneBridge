import type { BridgeApi, DesktopSettings, DeviceInfo, PairCode } from '../shared/api';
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
  avatar: $<HTMLImageElement>('avatar'),
  accName: $('accName'),
  accSub: $('accSub'),
  btnLogout: $<HTMLButtonElement>('btnLogout'),
  pairCode: $('pairCode'),
  pairQr: $<HTMLImageElement>('pairQr'),
  pairUrl: $('pairUrl'),
  pairTtl: $('pairTtl'),
  btnNewCode: $<HTMLButtonElement>('btnNewCode'),
  devices: $<HTMLUListElement>('devices'),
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
  log: $('log'),
  btnClearLog: $<HTMLButtonElement>('btnClearLog'),
  loginOverlay: $('loginOverlay'),
  loginStep1: $('loginStep1'),
  loginStep2: $('loginStep2'),
  btnGithub: $<HTMLButtonElement>('btnGithub'),
  btnLocal: $<HTMLButtonElement>('btnLocal'),
  oauthHint: $('oauthHint'),
  userCode: $('userCode'),
  verifyUri: $('verifyUri'),
  btnOpenVerify: $<HTMLButtonElement>('btnOpenVerify'),
  loginStatus: $('loginStatus'),
};

const state: {
  token: string | null;
  settings: DesktopSettings;
  pair: PairCode | null;
  phoneConnected: boolean;
  facing: 'front' | 'back';
  torch: boolean;
  verifyUri: string;
  pollToken: number;
} = {
  token: null,
  settings: {
    autoInject: true,
    pushSystemAudio: true,
    dictationLanguage: 'zh-CN',
    autoSubmit: false,
    minimizeToTray: true,
    micBridge: false,
    micSinkId: '',
    virtualCam: false,
  },
  pair: null,
  phoneConnected: false,
  facing: 'front',
  torch: false,
  verifyUri: '',
  pollToken: 0,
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
      log('error', 'WebRTC 连接失败，请检查手机与电脑是否在同一网段');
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

async function refreshPairCode(): Promise<void> {
  if (!state.token) return;
  try {
    const pair = await window.bridge.pair.code();
    state.pair = pair;
    els.pairCode.textContent = pair.code;
    els.pairQr.src = pair.qrDataUrl;
    els.pairUrl.textContent = pair.httpUrl.replace('http://', '');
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

/* ----------------------------------- auth ---------------------------------- */

function showLogin(): void {
  els.loginOverlay.classList.remove('hidden');
  els.loginStep1.hidden = false;
  els.loginStep2.hidden = true;
}

function hideLogin(): void {
  els.loginOverlay.classList.add('hidden');
}

async function boot(token: string, login: string, avatarUrl?: string): Promise<void> {
  state.token = token;
  hideLogin();
  els.accName.textContent = login;
  els.accSub.textContent = '已授权';
  if (avatarUrl) els.avatar.src = avatarUrl;

  const info = await window.bridge.info();
  els.hubInfo.textContent = `${info.localAddress}:${info.port}`;
  link.connect(info.port, token);
  await refreshPairCode();
  await loadDevices();
  log('ok', `中枢已启动，手机访问 ${info.hubUrl}`);
}

async function startGithubLogin(): Promise<void> {
  els.btnGithub.disabled = true;
  try {
    const flow = await window.bridge.auth.startDeviceFlow();
    if (!flow.configured) {
      els.oauthHint.textContent = flow.message ?? 'OAuth 未配置';
      els.btnGithub.disabled = false;
      return;
    }
    state.verifyUri = flow.verificationUri ?? '';
    els.userCode.textContent = flow.userCode ?? '----';
    els.verifyUri.textContent = state.verifyUri.replace('https://', '');
    els.loginStep1.hidden = true;
    els.loginStep2.hidden = false;
    els.loginStatus.textContent = '等待授权…';
    const generation = ++state.pollToken;
    const interval = Math.max(4, flow.interval ?? 5) * 1000;
    const poll = async (): Promise<void> => {
      if (generation !== state.pollToken || !flow.deviceCode) return;
      try {
        const res = await window.bridge.auth.pollDeviceFlow(flow.deviceCode);
        if (generation !== state.pollToken) return;
        if (res.status === 'ok') {
          log('ok', `GitHub 登录成功：${res.account.login}`);
          await boot(res.token, res.account.login, res.account.avatarUrl);
          return;
        }
        if (res.status === 'expired' || res.status === 'denied') {
          els.loginStatus.textContent = res.status === 'expired' ? '验证码已过期，请重新登录' : '授权被取消';
          els.loginStep1.hidden = false;
          els.loginStep2.hidden = true;
          els.btnGithub.disabled = false;
          return;
        }
        els.loginStatus.textContent = '等待你在浏览器里完成授权…';
      } catch (err) {
        els.loginStatus.textContent = `轮询失败: ${(err as Error).message}`;
      }
      window.setTimeout(poll, interval);
    };
    window.setTimeout(poll, interval);
  } catch (err) {
    els.oauthHint.textContent = `启动授权失败: ${(err as Error).message}`;
    els.btnGithub.disabled = false;
  }
}

/* ---------------------------------- wiring --------------------------------- */

function bindUi(): void {
  els.btnNewCode.onclick = () => void refreshPairCode();
  els.btnLogout.onclick = async () => {
    await window.bridge.auth.logout();
    link.destroy();
    state.token = null;
    showLogin();
  };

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

  els.btnClearLog.onclick = () => {
    els.log.innerHTML = '';
  };

  els.btnGithub.onclick = () => void startGithubLogin();
  els.btnOpenVerify.onclick = () => {
    if (state.verifyUri) void window.bridge.shell.open(state.verifyUri);
  };
  els.btnLocal.onclick = async () => {
    const session = await window.bridge.auth.local();
    if (session.token && session.account) await boot(session.token, session.account.login);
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
  const info = await window.bridge.info();
  els.hubInfo.textContent = `${info.localAddress}:${info.port}`;
  state.settings = await window.bridge.settings.get();
  els.autoInject.checked = state.settings.autoInject;
  els.autoSubmit.checked = state.settings.autoSubmit;
  els.pushAudioAuto.checked = state.settings.pushSystemAudio;
  els.micAuto.checked = state.settings.micBridge;
  els.vcamBadge.textContent = state.settings.virtualCam ? '等待手机' : '未启用';
  void refreshAudioOutputs();

  if (!info.oauthConfigured) {
    els.btnGithub.disabled = true;
    els.oauthHint.textContent = '未检测到 GITHUB_CLIENT_ID，可先用本地模式；配置后即可用 GitHub 登录。';
  }

  const session = await window.bridge.auth.session();
  if (session.token && session.account) {
    await boot(session.token, session.account.login, session.account.avatarUrl);
  } else {
    showLogin();
    setConnBadge('未登录', 'off');
  }

  setPhoneState(false);
  log('info', 'PhoneBridge 已启动');
}

void main();

window.addEventListener('beforeunload', () => link.destroy());
