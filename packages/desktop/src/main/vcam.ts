import http from 'node:http';

/**
 * Frame relay for the DirectShow virtual camera.
 *
 * The C++ filter cannot talk WebRTC, so the renderer encodes the phone video to
 * JPEG and PUTs it here; the filter GETs the newest one 30 times a second. A
 * loopback socket is the cheapest way to cross the process boundary without
 * shipping a native Node addon, and it has a nice side effect: the stream is
 * also readable by ffmpeg, VLC or OBS at http://127.0.0.1:8789/frame.jpg.
 *
 * Bound to 127.0.0.1 only — never expose this on the LAN.
 */
export const VCAM_PORT = 8789;

export class VirtualCamServer {
  private server: http.Server | null = null;
  private latest: Buffer | null = null;
  private latestAt = 0;
  private received = 0;
  private served = 0;

  start(): void {
    if (this.server) return;

    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';

      if (req.method === 'PUT' && url.startsWith('/frame')) {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
          size += chunk.length;
          // A 1080p JPEG is ~200 KB; anything past 8 MB is a bug, not a frame.
          if (size > 8 * 1024 * 1024) {
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          if (size === 0) {
            res.writeHead(400).end();
            return;
          }
          this.latest = Buffer.concat(chunks, size);
          this.latestAt = Date.now();
          this.received += 1;
          res.writeHead(204).end();
        });
        return;
      }

      if (req.method === 'GET' && (url.startsWith('/frame') || url.startsWith('/frame.jpg'))) {
        if (!this.latest) {
          res.writeHead(503, { 'content-type': 'text/plain' }).end('no frame yet');
          return;
        }
        this.served += 1;
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'content-length': String(this.latest.length),
          'cache-control': 'no-store',
        });
        res.end(this.latest);
        return;
      }

      if (url.startsWith('/health')) {
        const body = JSON.stringify({
          frames: this.received,
          served: this.served,
          ageMs: this.latestAt ? Date.now() - this.latestAt : null,
          bytes: this.latest?.length ?? 0,
        });
        res.writeHead(200, { 'content-type': 'application/json' }).end(body);
        return;
      }

      res.writeHead(404).end();
    });

    // Short timeouts: the filter polls constantly and a stuck socket would
    // starve the next frame.
    server.keepAliveTimeout = 4000;
    server.headersTimeout = 6000;

    server.on('error', (err) => {
      console.warn(`[vcam] 端口 ${VCAM_PORT} 不可用: ${(err as Error).message}`);
    });

    server.listen(VCAM_PORT, '127.0.0.1', () => {
      console.log(`[vcam] 帧服务已就绪: http://127.0.0.1:${VCAM_PORT}/frame.jpg`);
    });

    this.server = server;
  }

  stop(): void {
    this.server?.close();
    this.server = null;
    this.latest = null;
  }
}
