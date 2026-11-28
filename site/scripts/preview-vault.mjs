import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serve } from './serve.mjs';

const vault = path.resolve(process.env.VAULT_DIR ?? path.join(os.homedir(), 'Documents/notes'));
const script = path.join(vault, '.github/sync/sync.py');
const out = path.resolve('.preview-content');
const production = process.argv.includes('--build');

if (!fs.existsSync(script)) {
  console.error(`Sync script not found at ${script}. Set VAULT_DIR to your vault.`);
  process.exit(1);
}

const sync = spawnSync('python3', ['-I', '-B', script, '--vault', vault, '--out', out], { stdio: 'inherit' });
if (sync.status !== 0) process.exit(sync.status ?? 1);

const siteArg = process.argv.indexOf('--site');
const site = siteArg !== -1 ? process.argv[siteArg + 1] : process.env.SITE;
const env = { ...process.env, CONTENT_DIR: out, ...(site ? { SITE: site } : {}) };
if (!production) {
  spawn('npx', ['astro', 'dev', '--force'], { stdio: 'inherit', env }).on('exit', (code) => process.exit(code ?? 0));
} else {
  const build = spawnSync('npm', ['run', 'build'], { stdio: 'inherit', env });
  if (build.status !== 0) process.exit(build.status ?? 1);
  const port = Number(process.env.PORT ?? 4321);
  await serve('dist', port);
  console.log(`Production preview on http://127.0.0.1:${port} (search works here)`);
}
