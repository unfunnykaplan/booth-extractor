import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dir, '..');
const distDir = resolve(root, 'dist');
const publicDir = resolve(root, 'public');

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });
cpSync(publicDir, distDir, { recursive: true });

// 1. Bundle background service worker (ESM)
const bgResult = await Bun.build({
  entrypoints: [resolve(root, 'src/background.ts')],
  outdir: distDir,
  naming: 'background.js',
  target: 'browser',
  format: 'esm',
  minify: true,
  sourcemap: 'none',
});
if (!bgResult.success) {
  console.error('Background build failed:', bgResult.logs);
  process.exit(1);
}

// 2. Bundle content script (IIFE so Chrome loads it without ESM import issues)
const contentResult = await Bun.build({
  entrypoints: [resolve(root, 'src/content.ts')],
  outdir: distDir,
  naming: 'content.js',
  target: 'browser',
  format: 'iife',
  minify: true,
  sourcemap: 'none',
});
if (!contentResult.success) {
  console.error('Content script build failed:', contentResult.logs);
  process.exit(1);
}

// 3. Bundle Side Panel React app (ESM)
const panelResult = await Bun.build({
  entrypoints: [resolve(root, 'src/sidepanel/main.tsx')],
  outdir: distDir,
  naming: 'sidepanel.js',
  target: 'browser',
  format: 'esm',
  minify: true,
  sourcemap: 'none',
});
if (!panelResult.success) {
  console.error('Side Panel build failed:', panelResult.logs);
  process.exit(1);
}

// 4. Compile Tailwind CSS for Side Panel
const tw = spawnSync(
  resolve(root, 'node_modules/.bin/tailwindcss'),
  [
    '-i',
    resolve(root, 'src/sidepanel/index.css'),
    '-o',
    resolve(distDir, 'sidepanel.css'),
    '--minify',
  ],
  { cwd: root, stdio: 'inherit' }
);

if (tw.status !== 0) {
  console.error('Tailwind CSS build failed.');
  process.exit(tw.status ?? 1);
}

console.log('Built Chrome extension into dist/');
