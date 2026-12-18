import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const core = resolve(root, process.env.PIER_CORE_DIR ?? '../pier');
const config = JSON.parse(await readFile(resolve(root, 'tsconfig.json'), 'utf8'));
const target = resolve(root, '.verification/typecheck.json');
const paths = Object.fromEntries(
  Object.entries(config.compilerOptions.paths).map(([name, values]) => [
    name,
    values.map((value) => resolve(root, value)),
  ]),
);
paths['@ai-pier/core'] = [resolve(core, 'packages/core/src/index.ts')];
paths['@ai-pier/core/*'] = [resolve(core, 'packages/core/src/*.ts')];
// Missing Core is an explicit dependency failure; never replace it with local stubs.
await readFile(paths['@ai-pier/core'][0], 'utf8');
await mkdir(resolve(root, '.verification'), { recursive: true });
await writeFile(
  target,
  JSON.stringify({
    extends: resolve(root, 'tsconfig.json'),
    compilerOptions: { paths },
    include: config.include.map((value) => resolve(root, value)),
  }),
);
const run = spawnSync(
  process.execPath,
  [resolve(root, 'node_modules/typescript/bin/tsc'), '-p', target],
  {
    cwd: root,
    stdio: 'inherit',
  },
);
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
