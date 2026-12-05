import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const root = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(root, '..');
const dist = path.join(pkgRoot, 'dist');

fs.rmSync(dist, { recursive: true, force: true });

/** Bundle the main process and the preload script into self-contained CJS files. */
async function bundle(entry, outfile) {
  await build({
    entryPoints: [path.join(pkgRoot, entry)],
    outfile: path.join(dist, outfile),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    sourcemap: true,
    minify: false,
    external: ['electron'],
    logLevel: 'info',
    define: { 'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production') },
  });
}

await bundle('src/main/index.ts', 'main/index.js');
await bundle('src/preload/index.ts', 'preload/index.js');

/** Renderer: plain Vite build (no framework, keeps the bundle tiny). */
const viteBin = path.join(pkgRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'vite.cmd' : 'vite');
const viteFallback = path.resolve(pkgRoot, '..', '..', 'node_modules', '.bin', process.platform === 'win32' ? 'vite.cmd' : 'vite');
const bin = fs.existsSync(viteBin) ? viteBin : viteFallback;

await new Promise((resolve, reject) => {
  const child = spawn(bin, ['build', '--outDir', path.join(dist, 'renderer'), '--emptyOutDir'], {
    cwd: pkgRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`vite build exited with ${code}`))));
  child.on('error', reject);
});

console.log('\n✔ desktop build complete →', dist);
