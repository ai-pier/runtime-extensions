import { spawnSync } from 'node:child_process';
import { existsSync, globSync } from 'node:fs';
import { cp, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const requested = [];
const selectors = [];
let help = false;
let selectorsOnly = false;
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index++) {
  const argument = args[index];
  if (!selectorsOnly && argument === '--') {
    selectorsOnly = true;
  } else if (!selectorsOnly && argument === '--help') {
    help = true;
  } else if (!selectorsOnly && argument === '--extension-repo') {
    const path = args[++index];
    if (!path || !isAbsolute(path))
      throw new Error('--extension-repo requires an absolute repository path');
    requested.push(path);
  } else if (argument.startsWith('-')) {
    throw new Error('Unknown verification option at argument ' + (index + 1));
  } else {
    selectors.push(argument);
  }
}
if (help) {
  console.log(
    'node scripts/verify.mjs [--extension-repo /absolute/path]... [tests/example.test.ts...]',
  );
  console.log('Defaults to this repository and its main repository; tests run serially.');
  process.exit(0);
}

const common = fileURLToPath(new URL('../', import.meta.url));
const core = resolve(common, process.env.PIER_CORE_DIR ?? '../pier');
const repositories = [await realpath(common)];
const seen = new Set([await realpath(core), repositories[0]]);
for (const path of requested) {
  if (!(await stat(path)).isDirectory())
    throw new Error('Extension repository path must be a directory: ' + path);
  const canonical = await realpath(path);
  if (seen.has(canonical)) throw new Error('Duplicate repository path: ' + path);
  seen.add(canonical);
  repositories.push(canonical);
}
const sandbox = await mkdtemp(join(tmpdir(), 'pier-runtime-verification-'));
function portable(path) {
  const name = basename(path);
  return (
    !['.git', 'node_modules', 'dist', 'coverage', '.npmrc', '.env'].includes(name) &&
    !name.startsWith('.env.') &&
    !/\.(tgz|sqlite(?:-shm|-wal)?)$/.test(name)
  );
}
try {
  await cp(core, sandbox, { recursive: true, filter: portable });
  for (const path of repositories)
    for (const directory of ['packages', 'tests'])
      await cp(join(path, directory), join(sandbox, directory), {
        recursive: true,
        filter: portable,
      });
  const workspace = join(sandbox, 'pnpm-workspace.yaml');
  const text = await readFile(workspace, 'utf8');
  await writeFile(
    workspace,
    text + '\nminimumReleaseAgeExclude:\n  - "@anthropic-ai/claude-agent-sdk*"\n',
  );
  const configuration = join(sandbox, 'runtimes.json');
  const modules = [];
  await readFile(join(common, 'dist/acp/index.js'));
  for (const path of repositories) {
    const output = join(path, 'dist');
    const files = await readdir(output, { withFileTypes: true });
    for (const folder of files.filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== 'acp' &&
        entry.name !== 'packages' &&
        !entry.name.startsWith('provider-'),
    )) {
      const module = join(output, folder.name, 'index.js');
      await readFile(module);
      modules.push({ module });
    }
  }
  await writeFile(configuration, JSON.stringify(modules));
  const env = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;
  function pnpm(...args) {
    const result = spawnSync('pnpm', args, { cwd: sandbox, env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error('pnpm ' + args[0] + ' exited with status ' + result.status);
  }
  pnpm('install', '--no-frozen-lockfile');
  pnpm('build');
  if (env.PIER_TEST_DISTRIBUTION === '1' || env.PIER_NATIVE_SETUP === '1')
    pnpm('pack:distribution');
  // Only extension tests own this manifest. Core tests start isolated daemons
  // with their own stateDir/runtimes.json, which a process-wide override masks.
  const files = selectors.length
    ? selectors
    : globSync(['tests/*.test.{ts,mjs}', 'packages/*/test/*.test.{ts,mjs}'], {
        cwd: sandbox,
      }).sort();
  if (!files.length) throw new Error('No test files selected');
  const extensions = [];
  const standalone = [];
  for (const file of files) {
    const path = relative(sandbox, resolve(sandbox, file));
    const owned = repositories.some((root) => existsSync(join(root, path)));
    (owned ? extensions : standalone).push(file);
  }
  if (standalone.length) pnpm('test', ...standalone);
  if (extensions.length) {
    env.PIER_RUNTIME_CONFIG = configuration;
    pnpm('test', ...extensions);
  }
} finally {
  await rm(sandbox, { force: true, recursive: true });
}
