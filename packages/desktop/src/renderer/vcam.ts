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
