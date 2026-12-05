/**
 * Desktop side of the WebRTC session.
 *
 * The desktop is always the *offerer*: it publishes three m-lines —
 *   1. video  recvonly  ← the phone camera
 *   2. audio  recvonly  ← the phone microphone (optional monitoring)
 *   3. audio  sendonly  → the PC's system audio (loopback capture)
 * so the phone only has to attach its camera/mic tracks to the offered
 * transceivers and answer. This also makes reconnects trivial: whenever a phone
 * peer shows up we simply create a fresh offer.
 */

export type LinkState = 'idle' | 'connecting' | 'signaling' | 'connected' | 'failed';

export interface PeerLite {
  peerId: string;
  role: 'desktop' | 'phone';
  name: string;
  platform: string;
  connectedAt: number;
}

export interface LinkHooks {
  onState: (state: LinkState, detail?: string) => void;
  onPeers: (peers: PeerLite[]) => void;
  onPhoneStream: (stream: MediaStream | null) => void;
  onPhoneAudio: (stream: MediaStream | null) => void;
  onData: (msg: Record<string, unknown>) => void;
  onStats: (stats: { kbps: number; rttMs: number; width: number; height: number; codec: string }) => void;
  onLog: (level: 'info' | 'warn' | 'error' | 'ok', message: string) => void;
}

/**
 * LAN-only: no ICE servers on purpose.
 *
 * Phone and PC are on the same subnet, so the host candidate connects
 * directly. A public STUN server here would be actively harmful —
 * stun.l.google.com is unreachable from mainland China and ICE would block for
 * several seconds waiting on the STUN transaction before falling back to the
 * host candidate, which is exactly the "first frame takes forever" symptom.
 */
const ICE_SERVERS: RTCIceServer[] = [];

/**
 * Sorts the receiver's codec list so hardware-friendly H.264 Baseline comes
 * first. Doing it through `setCodecPreferences` is more reliable than editing
 * SDP text: the browser then negotiates the same order on renegotiation and
 * keeps RTX/FEC payloads correctly associated.
 */
function preferLowLatencyVideoCodecs(transceiver: RTCRtpTransceiver): void {
  const caps = RTCRtpReceiver.getCapabilities?.('video');
  if (!caps?.codecs?.length) return;
  type CodecCapability = { mimeType: string; clockRate: number; channels?: number; sdpFmtpLine?: string };
  const rank = (codec: CodecCapability): number => {
    if (codec.mimeType.toLowerCase() !== 'video/h264') return 3;
    const profile = /profile-level-id=([0-9a-f]{2})/i.exec(codec.sdpFmtpLine ?? '')?.[1]?.toLowerCase();
    return profile === '42' || profile === '58' ? 0 : 1;
  };
  const ordered = [...(caps.codecs as CodecCapability[])].sort((a, b) => rank(a) - rank(b));
  try {
    transceiver.setCodecPreferences(ordered);
  } catch {
    /* older Chromium: the SDP munging below still applies */
  }
}


/**
 * Reorders the video m-line so H.264 is offered ahead of VP8/VP9/AV1.
 *
 * The phone is the video sender and picks the first codec in our offer that it
 * also supports. Defaulting it to hardware H.264 instead of software VP8 cuts
 * per-frame encode time from ~40–80 ms to ~10–20 ms on a 1080p stream — the
 * single largest chunk of glass-to-glass latency after the jitter buffer. If a
 * device has no H.264 encoder it simply falls back to the next codec, so this
 * is safe to apply unconditionally.
 */
function preferH264(desc: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
  const sdp = desc.sdp;
  if (!sdp) return desc;

  const lines = sdp.split('\r\n');

  // Rank every H.264 payload type. Constrained-Baseline / Baseline profiles
  // (id starting 42 or 58) are the ones hardware encoders actually expose on
  // phones; Main/High (4d/64) often fall back to software or produce green
  // frames, so they go after the baseline ones but still ahead of VP8/VP9.
  const rank = new Map<string, number>();
  let inVideo = false;
  for (const line of lines) {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video');
    if (!inVideo) continue;
    const fm = line.match(/^a=fmtp:(\d+) (.*)$/);
    if (fm) {
      const profile = fm[2]!.match(/profile-level-id=([0-9a-fA-F]{2})/)?.[1]?.toLowerCase();
      if (profile) rank.set(fm[1]!, profile === '42' || profile === '58' ? 0 : 1);
    }
  }
  const h264Pts = new Set([...rank.keys()]);
  if (!h264Pts.size) return desc;

  const patched = lines
    .map((line) => {
      // Reorder the video payload list: baseline H.264, then other H.264, then
      // everything else — preserving the original relative order within groups.
      // Format is `m=video <port> <proto> <pt> <pt> ...`; the payload list is
      // one trailing group so every PT (including the first) gets reordered.
      const fm = line.match(/^m=video (\d+) ([\w/-]+) (.+)$/);
      if (fm) {
        const rest = fm[3]!.split(/\s+/);
        const h264 = rest.filter((pt) => h264Pts.has(pt));
        const baseline = h264.filter((pt) => rank.get(pt) === 0);
        const otherH264 = h264.filter((pt) => rank.get(pt) !== 0);
        const nonH264 = rest.filter((pt) => !h264Pts.has(pt));
        const ordered = [...baseline, ...otherH264, ...nonH264];
        return `m=video ${fm[1]} ${fm[2]} ${ordered.join(' ')}`;
      }
      return line;
    })
    .join('\r\n');
  return { ...desc, sdp: patched };
}

/**
 * Opus defaults to a mono, speech-tuned profile (~32 kbps). For LAN streaming
 * we want the music profile: full stereo, FEC and a much higher ceiling.
 * Munging the fmtp line on our own SDP is the reliable way to opt in — the
 * remote side honours whatever we declare here.
 */
function withStereoOpus(desc: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
  const sdp = desc.sdp;
  if (!sdp) return desc;
  // Opus payload types come from the rtpmap line, not the fmtp line.
  const pts = new Set<string>();
  const ptRegex = /a=rtpmap:(\d+) opus\/48000\/2/g;
  let m: RegExpExecArray | null;
  while ((m = ptRegex.exec(sdp))) pts.add(m[1]!);
  if (!pts.size) return desc;
  const patched = sdp
    .split('\r\n')
    .map((line) => {
      const fm = line.match(/^a=fmtp:(\d+) (.+)$/);
      if (fm && pts.has(fm[1]!)) {
        let params = fm[2]!;
        if (!/stereo=/.test(params)) {
          params += ';stereo=1;sprop-stereo=1;useinbandfec=1;maxaveragebitrate=256000';
        }
        return `a=fmtp:${fm[1]} ${params}`;
      }
      return line;
    })
    .join('\r\n');
  return { ...desc, sdp: patched };
}

export class BridgeLink {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private displayStream: MediaStream | null = null;
  private audioTrack: MediaStreamTrack | null = null;
  private audioTx: RTCRtpTransceiver | null = null;
  private statsTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private lastBytes = 0;
  private lastTs = 0;
  private manualClose = false;
  /**
   * Candidates that arrived before the remote description was applied.
   * `addIceCandidate` rejects in that window, and each rejection used to drop
   * the candidate for good — on a LAN the phone gathers and sends its host
   * candidate immediately after it answers, so losing it costs a retry round.
   */
  private pendingCandidates: RTCIceCandidateInit[] = [];
  /** Only capture desktop audio when the user asked for it. */
  private wantAudio = false;

  peerId = '';
  phonePeerId = '';
  token = '';
  port = 0;

  constructor(private readonly hooks: LinkHooks) {}

  /* --------------------------------- socket -------------------------------- */

  connect(port: number, token: string): void {
    this.port = port;
    this.token = token;
    this.manualClose = false;
    this.openSocket();
  }

  private openSocket(): void {
    this.closeSocket();
    this.hooks.onState('connecting');
    const platform = navigator.userAgent.includes('Win') ? 'windows' : navigator.userAgent.includes('Mac') ? 'macos' : 'linux';
    const url = `ws://127.0.0.1:${this.port}/ws?token=${encodeURIComponent(this.token)}&name=${encodeURIComponent('电脑端')}&platform=${platform}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.hooks.onLog('info', '已连接本地中枢');
    };

    ws.onmessage = (ev) => this.handleMessage(ev.data as string);

    ws.onerror = () => {
      this.hooks.onLog('error', '与本地中枢的连接出错');
    };

    ws.onclose = (ev) => {
      this.hooks.onState('idle', `socket closed (${ev.code})`);
      if (this.manualClose) return;
      // 4401 = bad/expired token, 4403 = device revoked. Retrying either in a
      // loop would hammer the hub forever on credentials that can never work;
      // surface the real reason instead and let the user re-pair / restart.
      if (ev.code === 4401) {
        this.hooks.onLog('error', '中枢鉴权失败（令牌已失效），请重新生成本机会话');
        return;
      }
      if (ev.code === 4403) {
        this.hooks.onLog('warn', '本设备已被解除配对，请重新扫码配对');
        return;
      }
      this.reconnectTimer = window.setTimeout(() => this.openSocket(), 800);
    };
  }

  private closeSocket(): void {
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'hello.ok': {
        this.peerId = String(msg.peerId);
        const peers = (msg.peers as PeerLite[]) ?? [];
        this.hooks.onPeers(peers);
        this.hooks.onLog('info', `信令就绪，当前在线 ${peers.length} 个设备`);
        const phone = peers.find((p) => p.role === 'phone');
        if (phone) void this.startSession(phone.peerId);
        break;
      }
      case 'peers': {
        const peers = (msg.peers as PeerLite[]) ?? [];
        this.hooks.onPeers(peers);
        break;
      }
      case 'peer.joined': {
        const peer = msg.peer as PeerLite;
        this.hooks.onLog('info', `手机「${peer.name}」已加入`);
        if (peer.role === 'phone') void this.startSession(peer.peerId);
        break;
      }
      case 'peer.left': {
        const peer = msg.peer as PeerLite;
        if (peer.peerId === this.phonePeerId) {
          this.hooks.onLog('warn', `手机「${peer.name}」已断开`);
          this.closePeer();
          this.phonePeerId = '';
          this.hooks.onPhoneStream(null);
          this.hooks.onPhoneAudio(null);
          this.hooks.onState('idle');
        }
        break;
      }
      case 'signal':
        void this.handleSignal(String(msg.kind), msg.payload as Record<string, unknown>);
        break;
      case 'error':
        this.hooks.onLog('error', `${String(msg.code)}: ${String(msg.message)}`);
        break;
      default:
        break;
    }
  }

  private send(msg: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /* --------------------------------- session -------------------------------- */

  async startSession(peerId: string): Promise<void> {
    if (this.phonePeerId === peerId && this.pc && this.pc.connectionState !== 'failed') return;
    this.phonePeerId = peerId;
    this.closePeer();
    this.hooks.onState('signaling');

    const pc = new RTCPeerConnection({
      iceServers: ICE_SERVERS,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
      // Gather host candidates as soon as the peer exists instead of waiting for
      // the first offer round-trip. On a LAN this shaves the ICE phase down to
      // a few milliseconds.
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;

    const videoTx = pc.addTransceiver('video', { direction: 'recvonly' });
    preferLowLatencyVideoCodecs(videoTx);
    pc.addTransceiver('audio', { direction: 'recvonly' });

    const track = this.wantAudio ? await this.ensureAudioTrack() : null;
    if (track && pc === this.pc) {
      this.audioTx = pc.addTransceiver(track, { direction: 'sendonly' });
      this.hooks.onLog('ok', '系统声音回环已就绪');
    }

    pc.ontrack = (ev) => {
      if (ev.track.kind === 'video') {
        const stream = ev.streams[0] ?? new MediaStream([ev.track]);
        this.tuneReceiver(ev.receiver);
        this.hooks.onPhoneStream(stream);
        this.hooks.onLog('ok', '已接收手机摄像头画面');
      } else {
        // Phone microphone. The renderer decides where it goes: nowhere
        // (default), or into a virtual cable so other apps can pick it up as
        // a real microphone. Playing it on the speakers would feed back.
        this.tuneReceiver(ev.receiver);
        this.hooks.onPhoneAudio(ev.streams[0] ?? new MediaStream([ev.track]));
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === 'connected') {
        this.hooks.onState('connected');
        // Re-apply once media is flowing: setParameters is a no-op before the
        // first packets and some builds reset the target on renegotiation.
        for (const receiver of pc.getReceivers()) this.tuneReceiver(receiver);
        void this.tuneAudioSender(pc);
        this.startStats();
      } else if (state === 'failed' || state === 'disconnected') {
        this.hooks.onState(state === 'failed' ? 'failed' : 'signaling', state);
        this.stopStats();
      }
    };

    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      this.send({ type: 'signal', to: peerId, kind: 'candidate', payload: ev.candidate.toJSON() });
    };

    const dc = pc.createDataChannel('ctl', { ordered: true });
    this.bindDataChannel(dc);

    const offer = await pc.createOffer();
    // Opus defaults to mono speech at ~32 kbps. Stereo + high bitrate makes
    // both directions sound like music instead of a phone call. H264 ordering
    // gets the phone onto its hardware encoder, which is the biggest latency
    // win after the jitter buffer.
    await pc.setLocalDescription(preferH264(withStereoOpus(offer)));
    this.send({ type: 'signal', to: peerId, kind: 'offer', payload: pc.localDescription?.toJSON() });
    this.hooks.onLog('info', '已发送 SDP offer，等待手机应答');
  }

  private async handleSignal(kind: string, payload: Record<string, unknown>): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    try {
      if (kind === 'answer') {
        await pc.setRemoteDescription(payload as unknown as RTCSessionDescriptionInit);
        this.hooks.onLog('info', '已收到 SDP answer');
        await this.flushPendingCandidates(pc);
      } else if (kind === 'candidate' && payload) {
        // No remote description yet → keep it and apply once there is one.
        if (!pc.remoteDescription) {
          this.pendingCandidates.push(payload as unknown as RTCIceCandidateInit);
          return;
        }
        await pc.addIceCandidate(payload as unknown as RTCIceCandidateInit);
      } else if (kind === 'offer') {
        // Phone renegotiation (e.g. camera restart): answer and re-attach audio.
        await pc.setRemoteDescription(payload as unknown as RTCSessionDescriptionInit);
        await this.flushPendingCandidates(pc);
        const track = this.wantAudio ? await this.ensureAudioTrack() : null;
        if (track) {
          const tx = this.audioTx ?? pc.getTransceivers().find((t) => t.direction === 'sendonly');
          if (tx) await tx.sender.replaceTrack(track);
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(withStereoOpus(answer));
        this.send({ type: 'signal', to: this.phonePeerId, kind: 'answer', payload: pc.localDescription?.toJSON() });
      }
    } catch (err) {
      this.hooks.onLog('error', `信令处理失败: ${(err as Error).message}`);
    }
  }

  private async flushPendingCandidates(pc: RTCPeerConnection): Promise<void> {
    const queued = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (err) {
        this.hooks.onLog('warn', `补灌 ICE 候选失败: ${(err as Error).message}`);
      }
    }
  }

  /**
   * Chromium keeps a 200–500 ms jitter buffer by default. On a LAN where
   * packets arrive in order that buffer is pure added latency, and it is the
   * single biggest chunk of the delay you feel when waving at the camera.
   *
   * `jitterBufferTarget` (ms) is the modern knob; `playoutDelayHint` (seconds)
   * is the older one and is still what some Electron builds honour, so both
   * get pinned. Audio keeps a small floor — zero makes it crackle.
   */
  private tuneReceiver(receiver: RTCRtpReceiver): void {
    const r = receiver as RTCRtpReceiver & {
      playoutDelayHint?: number;
      jitterBufferTarget?: number;
    };
    const isVideo = receiver.track?.kind === 'video';
    // `motion` tells the decoder to prioritise frame freshness over detail,
    // which is what a live camera feed wants. `speech` keeps the Opus decoder
    // on its low-delay path for the phone mic.
    if (receiver.track) receiver.track.contentHint = isVideo ? 'motion' : 'speech';
    try {
      r.jitterBufferTarget = isVideo ? 0 : 60;
      r.playoutDelayHint = isVideo ? 0 : 0.06;
    } catch {
      /* older Chromium without the knob: nothing to do */
    }
  }

  /** Raise the PC→phone audio bitrate so music does not sound muffled. */
  private async tuneAudioSender(pc: RTCPeerConnection): Promise<void> {
    const sender = pc.getSenders().find((s) => s.track?.kind === 'audio');
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings?.length) return;
      // Must be at least what the SDP advertises (maxaveragebitrate), otherwise
      // the encoder is capped here and the extra quality is never used.
      for (const encoding of params.encodings) encoding.maxBitrate = 256_000;
      await sender.setParameters(params);
    } catch {
      /* older Chromium: ignore */
    }
  }

  private bindDataChannel(dc: RTCDataChannel): void {
    this.dc = dc;
    dc.onopen = () => this.hooks.onLog('ok', '数据通道已建立');
    dc.onmessage = (ev) => {
      try {
        this.hooks.onData(JSON.parse(ev.data as string) as Record<string, unknown>);
      } catch {
        /* ignore malformed */
      }
    };
    dc.onclose = () => {
      if (this.dc === dc) this.dc = null;
    };
  }

  closePeer(): void {
    this.stopStats();
    this.pendingCandidates = [];
    if (this.dc) {
      try {
        this.dc.close();
      } catch {
        /* ignore */
      }
      this.dc = null;
    }
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.audioTx = null;
      try {
        this.pc.close();
      } catch {
        /* ignore */
      }
      this.pc = null;
    }
  }

  /* ------------------------------- system audio ----------------------------- */

  async ensureAudioTrack(): Promise<MediaStreamTrack | null> {
    if (this.audioTrack && this.audioTrack.readyState === 'live') return this.audioTrack;
    try {
      // Electron answers this with a screen source + `audio: 'loopback'`.
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      const audio = stream.getAudioTracks()[0];
      for (const vt of stream.getVideoTracks()) vt.stop();
      if (!audio) {
        this.hooks.onLog('warn', '没有拿到系统音频轨道（Linux 或系统权限不足），本次仅推送画面');
        return null;
      }
      this.displayStream = stream;
      this.audioTrack = audio;
      // Opus defaults to a speech profile (~32 kbps mono). The phone is acting
      // as a speaker here, so ask for the music profile and a wider bitrate.
      audio.contentHint = 'music';
      audio.onended = () => {
        this.audioTrack = null;
        this.displayStream = null;
        this.hooks.onLog('warn', '系统声音捕获已结束');
      };
      return audio;
    } catch (err) {
      this.hooks.onLog('warn', `系统声音捕获失败: ${(err as Error).message}`);
      return null;
    }
  }

  /** Attach or detach the loopback track on an established session. */
  async setAudioEnabled(enabled: boolean): Promise<boolean> {
    const pc = this.pc;
    this.wantAudio = enabled;
    if (!pc) return false;
    if (!enabled) {
      const sender = this.audioTx?.sender ?? pc.getSenders().find((s) => s.track?.kind === 'audio');
      await sender?.replaceTrack(null);
      // Actually end the screen/audio capture instead of leaving it running in
      // the background: getDisplayMedia keeps the capture session alive (and
      // the OS "sharing" indicator lit) until the track is stopped.
      this.stopAudio();
      this.hooks.onLog('info', '已停止向手机推送电脑声音');
      return true;
    }
    const track = await this.ensureAudioTrack();
    if (!track) return false;
    const transceiver = this.audioTx;
    if (transceiver) {
      await transceiver.sender.replaceTrack(track);
    } else {
      this.audioTx = pc.addTransceiver(track, { direction: 'sendonly' });
      // Renegotiate so the phone picks up the new m-line.
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.send({ type: 'signal', to: this.phonePeerId, kind: 'offer', payload: pc.localDescription?.toJSON() });
    }
    this.hooks.onLog('ok', '已开始向手机推送电脑声音');
    return true;
  }

  /** Keep the session in sync with the "自动推送电脑声音" preference. */
  setWantAudio(enabled: boolean): void {
    this.wantAudio = enabled;
  }

  stopAudio(): void {
    this.audioTrack?.stop();
    this.audioTrack = null;
    this.displayStream = null;
  }

  /* --------------------------------- control -------------------------------- */

  sendControl(action: string, value?: unknown): void {
    if (this.dc?.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'cmd', action, value }));
      return;
    }
    if (this.phonePeerId) this.send({ type: 'control', to: this.phonePeerId, action, value });
  }

  /* ---------------------------------- stats --------------------------------- */

  private startStats(): void {
    this.stopStats();
    this.lastBytes = 0;
    this.lastTs = performance.now();
    this.statsTimer = window.setInterval(async () => {
      const pc = this.pc;
      if (!pc) return;
      try {
        const report = await pc.getStats();
        let kbps = 0;
        let width = 0;
        let height = 0;
        let codec = '';
        let rttMs = 0;
        report.forEach((s) => {
          if (s.type === 'inbound-rtp' && s.kind === 'video') {
            const bytes = Number(s.bytesReceived ?? 0);
            const now = performance.now();
            if (this.lastBytes > 0 && now > this.lastTs) {
              kbps = ((bytes - this.lastBytes) * 8) / (now - this.lastTs);
            }
            this.lastBytes = bytes;
            this.lastTs = now;
            width = Number(s.frameWidth ?? 0);
            height = Number(s.frameHeight ?? 0);
            if (s.codecId) {
              const c = report.get(s.codecId);
              codec = String(c?.mimeType ?? '').replace('video/', '');
            }
          }
          if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.currentRoundTripTime) {
            rttMs = Math.round(Number(s.currentRoundTripTime) * 1000);
          }
        });
        this.hooks.onStats({ kbps: Math.round(kbps), rttMs, width, height, codec });
      } catch {
        /* ignore */
      }
    }, 2000);
  }

  private stopStats(): void {
    if (this.statsTimer) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  /* --------------------------------- teardown ------------------------------- */

  destroy(): void {
    this.manualClose = true;
    this.closePeer();
    this.stopAudio();
    this.closeSocket();
  }
}
