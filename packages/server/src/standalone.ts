/**
 * Standalone hub runner — handy for testing the API from a phone browser
 * without launching Electron:  `node dist/standalone.js`
 */
import path from 'node:path';
import { startBridge } from './index';

async function main() {
  const dataDir = process.env.PHONEBRIDGE_DATA_DIR ?? path.resolve(process.cwd(), 'data');
  const handle = await startBridge({
    dataDir,
    port: Number(process.env.PHONEBRIDGE_PORT ?? 8787),
    githubClientId: process.env.PHONEBRIDGE_GITHUB_CLIENT_ID,
    publicDir: process.env.PHONEBRIDGE_PUBLIC_DIR ?? path.resolve(process.cwd(), 'public'),
    verbose: process.env.PHONEBRIDGE_VERBOSE === '1',
  });

  console.log(`\n  Hub ready → ${handle.httpUrl}\n  WebSocket → ${handle.wsUrl}\n`);

  const shutdown = async () => {
    await handle.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
