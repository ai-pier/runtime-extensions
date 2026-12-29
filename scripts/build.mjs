import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildRuntime } from './build-runtime.mjs';

const root = new URL('../', import.meta.url).pathname;
const core = resolve(root, process.env.PIER_CORE_DIR ?? '../pier');
const contractIndex = process.argv.indexOf('--contract');
if (contractIndex >= 0 && !process.argv[contractIndex + 1])
  throw new Error('--contract requires an explicit core package directory.');
const contractDirectory = contractIndex < 0 ? undefined : resolve(process.argv[contractIndex + 1]);
const pack = process.argv.includes('--pack');
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const allTargets = ['claude', 'codex', 'agy', 'agy-app', 'acp', 'pi', 'zcode', 'dsh'];
const defaultPackTargets = ['claude', 'codex', 'agy', 'agy-app', 'pi', 'zcode', 'dsh'];
const defaultVersions = {
  claude: '0.1.0',
  codex: '0.1.0',
  agy: '0.2.0',
  'agy-app': '0.3.1',
  acp: '0.1.0',
  pi: '0.1.0',
  zcode: '0.1.0',
  dsh: '0.1.0',
};

const rawTargets = process.env.PIER_RUNTIME_TARGETS?.trim();
const targets = !rawTargets
  ? pack
    ? defaultPackTargets
    : allTargets
  : rawTargets === 'all'
    ? allTargets
    : [
        ...new Set(
          rawTargets
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean),
        ),
      ];

if (!targets.length) {
  throw new Error('PIER_RUNTIME_TARGETS must specify at least one runtime target.');
}
for (const id of targets) {
  if (!allTargets.includes(id)) {
    throw new Error(`Unknown runtime target "${id}". Expected one of: ${allTargets.join(', ')}`);
  }
}

for (const id of targets) {
  const packages =
    id === 'claude'
      ? ['@anthropic-ai/claude-agent-sdk', 'chokidar', 'lru-cache', 'zod']
      : id === 'codex'
        ? ['json-rpc-2.0', 'ws', 'zod']
        : id === 'pi' || id === 'zcode'
          ? ['chokidar', 'split2', 'zod']
          : id === 'dsh'
            ? ['chokidar', 'json-rpc-2.0', 'split2', 'zod']
            : id === 'acp'
              ? ['zod']
              : ['@bufbuild/protobuf', 'chokidar', 'lru-cache', 'zod'];
  const entries = {
    index:
      id === 'agy-app'
        ? 'packages/agy/src/app-extension.ts'
        : 'packages/' + id + '/src/extension.ts',
    ...(id === 'claude' && { 'history-worker': 'packages/claude/src/history-worker.ts' }),
    ...(id === 'pi' && { cli: 'packages/pi/src/cli.ts' }),
    ...(id === 'agy-app' && { sidecar: 'packages/agy/src/app-sidecar.ts' }),
    ...(id === 'zcode' && { cli: 'packages/zcode/src/cli.ts' }),
  };
  await buildRuntime({
    root,
    core,
    ...(contractDirectory && { contractDirectory }),
    common: root,
    id,
    entries,
    version: defaultVersions[id],
    ...(id === 'agy-app' && {
      exports: { '.': './index.js', './sidecar': './sidecar.js' },
    }),
    ...(id === 'pi' && {
      exports: { '.': './index.js', './cli': './cli.js' },
      readme: 'packages/pi/README.md',
    }),
    ...(id === 'zcode' && {
      exports: { '.': './index.js', './cli': './cli.js' },
    }),
    pack,
    dependencies: Object.fromEntries(packages.map((name) => [name, manifest.dependencies[name]])),
  });
}
