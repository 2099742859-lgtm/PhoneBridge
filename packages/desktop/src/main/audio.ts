import { desktopCapturer, session } from 'electron';

/**
 * Electron has no "capture system audio" API of its own; the supported path is
 * to answer `getDisplayMedia` with a screen source plus `audio: 'loopback'`.
 * Windows (WASAPI loopback) and macOS 13+ support this. On Linux the audio
 * track is simply absent, and the renderer falls back to camera-only mode.
 */
export function setupSystemAudioCapture(): void {
  session.defaultSession.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 },
          fetchWindowIcons: false,
        });
        if (sources.length === 0) {
          callback({});
          return;
        }
        // `audio: 'loopback'` is what makes the remote phone hear the PC.
        callback({ video: sources[0], audio: 'loopback' } as unknown as Parameters<typeof callback>[0]);
      } catch {
        callback({});
      }
    },
    { useSystemPicker: false },
  );
}
