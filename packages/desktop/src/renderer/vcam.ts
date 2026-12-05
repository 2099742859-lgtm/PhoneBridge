/**
 * Feeds the phone video into the DirectShow virtual camera.
 *
 * Every tick draws the received stream onto a canvas, encodes a JPEG and PUTs it
 * to the main-process relay (see main/vcam.ts). The C++ filter polls that relay.
 *
 * JPEG rather than raw frames on purpose: 1080p RGB32 is 8 MB per frame, which
 * is 240 MB/s of copying at 30 fps for no visible benefit. At quality 0.85 a
 * frame is ~200 KB and the artefacts are invisible once the app scales it.
 */
export class VirtualCamPump {
  private timer: number | null = null;
  private inFlight = false;
  private failures = 0;
  private readonly canvas = document.createElement('canvas');
  private readonly ctx = this.canvas.getContext('2d', { alpha: false });

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly onStatus: (text: string, ok: boolean) => void,
  ) {}

  get running(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer !== null) return;
    this.failures = 0;
    this.timer = window.setInterval(() => void this.tick(), 33);
    this.onStatus('推流中', true);
  }

  stop(): void {
    // Only report a state change when it was actually running — `stop()` is
    // also called on every "phone disconnected" even when the virtual camera
    // was never started, which used to flip the badge to "已停止".
    if (this.timer === null) return;
    window.clearInterval(this.timer);
    this.timer = null;
    this.onStatus('已停止', false);
  }

  private async tick(): Promise<void> {
    if (this.inFlight) return;
    const video = this.video;
    if (!video.videoWidth || video.readyState < 2) return;

    // Cap at 1080p; the filter rescales to whatever the consumer negotiated.
    const width = Math.min(video.videoWidth, 1920);
    const height = Math.max(2, Math.round((video.videoHeight / video.videoWidth) * width));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    if (!this.ctx) return;
    this.ctx.drawImage(video, 0, 0, width, height);

    this.inFlight = true;
    try {
      const blob = await new Promise<Blob | null>((resolve) =>
        this.canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.85),
      );
      if (blob) {
        const res = await fetch('http://127.0.0.1:8789/frame', { method: 'PUT', body: blob });
        this.failures = res.ok ? 0 : this.failures + 1;
      }
    } catch {
      this.failures += 1;
    } finally {
      this.inFlight = false;
    }

    if (this.failures === 20) this.onStatus('推流异常', false);
  }
}

/**
 * Keeps the virtual camera supplied while no phone is connected.
 *
 * The relay answers 503 until a frame arrives, and consumers that expect a
 * steady sample stream (Chromium's Media Foundation path, some conference apps)
 * surface that as `NotReadableError` — "camera is in use" — even though the
 * device itself is fine and simply has nothing to show yet. Painting a
 * "waiting for phone" card keeps the pin healthy and tells the user what to do.
 */
export class IdleFramePainter {
  private timer: number | null = null;
  private inFlight = false;
  private readonly canvas = document.createElement('canvas');

  constructor(private readonly onStatus?: (text: string, ok: boolean) => void) {}

  get running(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer !== null) return;
    void this.paint();
    this.timer = window.setInterval(() => void this.paint(), 1500);
    this.onStatus?.('等待手机', false);
  }

  stop(): void {
    if (this.timer === null) return;
    window.clearInterval(this.timer);
    this.timer = null;
  }

  private async paint(): Promise<void> {
    if (this.inFlight) return;
    const width = 1280;
    const height = 720;
    if (this.canvas.width !== width) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    ctx.fillStyle = '#0a0a0b';
    ctx.fillRect(0, 0, width, height);

    // A hairline dashed frame, same visual language as the desktop window.
    ctx.strokeStyle = '#2a2a2e';
    ctx.lineWidth = 2;
    ctx.setLineDash([10, 10]);
    ctx.strokeRect(40, 40, width - 80, height - 80);
    ctx.setLineDash([]);

    ctx.textAlign = 'center';
    ctx.fillStyle = '#f4f4f5';
    ctx.font = '600 52px system-ui, "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillText('等待手机连接', width / 2, height / 2 - 20);

    ctx.fillStyle = '#8a8a92';
    ctx.font = '400 26px system-ui, "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillText('打开 PhoneBridge App，扫码或输入配对码', width / 2, height / 2 + 40);

    ctx.fillStyle = '#5a5a62';
    ctx.font = '400 20px system-ui, sans-serif';
    ctx.fillText('PhoneBridge', width / 2, height - 80);

    this.inFlight = true;
    try {
      const blob = await new Promise<Blob | null>((resolve) =>
        this.canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.85),
      );
      if (blob) await fetch('http://127.0.0.1:8789/frame', { method: 'PUT', body: blob });
    } catch {
      /* the relay may not be listening yet; the next tick retries */
    } finally {
      this.inFlight = false;
    }
  }
}
