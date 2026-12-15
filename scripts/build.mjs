import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildRuntime } from './build-runtime.mjs';

const root = new URL('../', import.meta.url).pathname;
const core = resolve(root, process.env.PIER_CORE_DIR ?? '../pier');
const pack = process.argv.includes('--pack');
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

for (const id of ['claude', 'codex', 'agy', 'agy-app']) {
  const packages =
    id === 'claude'
      ? ['@anthropic-ai/claude-agent-sdk', 'chokidar', 'lru-cache']
      : id === 'codex'
        ? ['json-rpc-2.0', 'ws', 'zod']
        : ['chokidar', 'lru-cache', 'zod'];
  const entries = {
    index:
      id === 'agy-app'
        ? 'packages/agy/src/app-extension.ts'
        : 'packages/' + id + '/src/extension.ts',
    ...(id === 'claude' && { 'history-worker': 'packages/claude/src/history-worker.ts' }),
    ...(id === 'agy-app' && { sidecar: 'packages/agy/src/app-sidecar.ts' }),
  };
  await buildRuntime({
    root,
    core,
    common: root,
    id,
    entries,
    ...(id === 'agy' && { version: '0.2.0' }),
    ...(id === 'agy-app' && {
      version: '0.3.1',
      exports: { '.': './index.js', './sidecar': './sidecar.js' },
    }),
    pack,
    dependencies: Object.fromEntries(packages.map((name) => [name, manifest.dependencies[name]])),
  });
}
