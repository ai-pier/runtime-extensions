import { spawnSync } from 'node:child_process';
import { existsSync, globSync } from 'node:fs';
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const requested = [];
const selectors = [];
let help = false;
let includeCore = false;
let selectorsOnly = false;
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index++) {
  const argument = args[index];
  if (!selectorsOnly && argument === '--') {
    selectorsOnly = true;
  } else if (!selectorsOnly && argument === '--help') {
    help = true;
  } else if (!selectorsOnly && argument === '--include-core') {
    includeCore = true;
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
    'node scripts/verify.mjs [--include-core] [--extension-repo /absolute/path]... [tests/example.test.ts...]',
  );
  console.log(
    'Defaults to every extension repository test. --include-core also selects Core tests.',
  );
  console.log(
    'All test runners are serial. Staging, caches and temporary files stay in this worktree.',
  );
  console.log(
    'Optional env overrides for local/intranet runs: PIER_VERIFY_REGISTRY=<http(s)://...>, PIER_VERIFY_STORE_DIR=<abs-path>.',
  );
  process.exit(0);
}

const defaultRegistry = 'https://registry.npmjs.org';
const rawRegistry = process.env.PIER_VERIFY_REGISTRY?.trim();
let registry = defaultRegistry;
if (rawRegistry) {
  let parsed;
  try {
    parsed = new URL(rawRegistry);
  } catch {
    throw new Error('PIER_VERIFY_REGISTRY must be a valid http(s) URL.');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    /[\r\n\s]/.test(rawRegistry)
  ) {
    throw new Error('PIER_VERIFY_REGISTRY must be a valid http(s) URL without whitespace.');
  }
  registry = parsed.href.replace(/\/+$/, '');
}
const rawStoreDir = process.env.PIER_VERIFY_STORE_DIR?.trim();
if (rawStoreDir && (!isAbsolute(rawStoreDir) || /[\r\n]/.test(rawStoreDir))) {
  throw new Error('PIER_VERIFY_STORE_DIR must be an absolute path.');
}

const common = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const core = await realpath(resolve(common, process.env.PIER_CORE_DIR ?? '../pier'));
if (core === common) throw new Error('Core and extension repositories must be distinct.');
const localPnpm = join(common, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs');
await readFile(localPnpm);
const repositories = [common];
const seen = new Set([core, common]);
for (const path of requested) {
  if (!(await stat(path)).isDirectory())
    throw new Error('Extension repository path must be a directory: ' + path);
  const canonical = await realpath(path);
  if (seen.has(canonical)) throw new Error('Duplicate repository path: ' + path);
  seen.add(canonical);
  repositories.push(canonical);
}
const verification = join(common, '.verification');
const temporary = join(common, '.t');
await mkdir(verification, { recursive: true });
await mkdir(temporary, { recursive: true });
const sandbox = await mkdtemp(join(verification, 'run-'));
function portable(path) {
  const name = basename(path);
  return (
    !['.git', '.verification', '.t', 'node_modules', 'dist', 'coverage', '.npmrc', '.env'].includes(
      name,
    ) &&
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
  // Quality tests inspect extension build and release metadata. Core builds below use direct entrypoints.
  for (const file of ['build.mjs', 'build-runtime.mjs'])
    await copyFile(join(common, 'scripts', file), join(sandbox, 'scripts', file));
  await mkdir(join(sandbox, '.github', 'workflows'), { recursive: true });
  await copyFile(
    join(common, '.github', 'workflows', 'release.yml'),
    join(sandbox, '.github', 'workflows', 'release.yml'),
  );

  const workspace = join(sandbox, 'pnpm-workspace.yaml');
  const text = await readFile(workspace, 'utf8');
  for (const key of ['verifyDepsBeforeRun', 'minimumReleaseAgeExclude']) {
    if (new RegExp('^' + key + '\\s*:', 'm').test(text))
      throw new Error('Core workspace already defines verification-owned setting: ' + key);
  }
  await writeFile(
    workspace,
    text +
      '\nverifyDepsBeforeRun: false\nminimumReleaseAgeExclude:\n  - "@anthropic-ai/claude-agent-sdk*"\n',
  );
  const storeDir = rawStoreDir || join(verification, 'pnpm-store');
  await writeFile(
    join(sandbox, '.npmrc'),
    [
      ['store-dir', storeDir],
      ['cache-dir', join(verification, 'pnpm-cache')],
      ['state-dir', join(verification, 'pnpm-state')],
      ['registry', registry],
    ]
      .map(([key, value]) => key + '=' + value)
      .join('\n') + '\n',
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

  const available = globSync(
    ['tests/*.test.{ts,mjs}', 'packages/*/test/*.test.{ts,mjs}', 'plugins/*/test/*.test.{ts,mjs}'],
    { cwd: sandbox },
  ).sort();
  const owned = (file) => repositories.some((root) => existsSync(join(root, file)));
  const selected = selectors.length
    ? selectors.map((file) => relative(sandbox, resolve(sandbox, file)))
    : available.filter((file) => includeCore || owned(file));
  if (!selected.length) throw new Error('No test files selected');
  const extensions = [];
  const standalone = [];
  for (const file of selected) {
    if (!available.includes(file)) throw new Error('Unknown test file selector: ' + file);
    if (!owned(file) && !includeCore)
      throw new Error('Core test selector requires --include-core: ' + file);
    (owned(file) ? extensions : standalone).push(file);
  }
  if (new Set(selected).size !== selected.length) throw new Error('Duplicate test file selector');
  console.log(
    'Verification selected ' +
      extensions.length +
      ' extension and ' +
      standalone.length +
      ' Core test files.',
  );

  const env = {
    ...process.env,
    PATH: join(common, 'node_modules', '.bin') + delimiter + (process.env.PATH ?? ''),
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    PNPM_HOME: join(verification, 'pnpm-home'),
    npm_config_cache: join(verification, 'npm-cache'),
  };
  delete env.PIER_RUNTIME_CONFIG;
  function node(arguments_, cwd = sandbox) {
    const result = spawnSync(process.execPath, arguments_, { cwd, env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(
        'node ' +
          arguments_[0] +
          ' exited with status ' +
          result.status +
          ', signal ' +
          result.signal,
      );
  }
  // Preserve exact lock versions while routing staged tarballs through the selected registry
  // (defaults to public npmjs; local runs may opt into PIER_VERIFY_REGISTRY / PIER_VERIFY_STORE_DIR).
  const lockfile = join(sandbox, 'pnpm-lock.yaml');
  if (existsSync(lockfile)) {
    const lock = await readFile(lockfile, 'utf8');
    await writeFile(
      lockfile,
      lock.replace(/https?:\/\/[^/\s]+\/([^\s,}]+\.tgz)/g, (_, path) => `${registry}/${path}`),
    );
  }
  // Install is explicit and local. No subsequent package-manager run may implicitly reinstall.
  node([
    localPnpm,
    'install',
    '--no-frozen-lockfile',
    ...(rawStoreDir ? ['--prefer-offline'] : []),
    '--store-dir',
    storeDir,
    '--config.cache-dir=' + join(verification, 'pnpm-cache'),
    '--config.state-dir=' + join(verification, 'pnpm-state'),
    '--registry=' + registry,
  ]);
  node([join(sandbox, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json']);
  const plugins = await readdir(join(sandbox, 'plugins'), { withFileTypes: true });
  for (const plugin of plugins
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const directory = join(sandbox, 'plugins', plugin.name);
    if ((await readdir(directory)).length === 0) continue;
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    if (manifest.scripts?.build !== 'node build.mjs')
      throw new Error('Unknown Core plugin build entrypoint: ' + plugin.name);
    node(['build.mjs'], directory);
  }
  const web = join(sandbox, 'apps', 'web');
  const webManifest = JSON.parse(await readFile(join(web, 'package.json'), 'utf8'));
  if (webManifest.scripts?.build !== 'node build.mjs')
    throw new Error('Unknown Core Web build entrypoint');
  node(['build.mjs'], web);
  if (env.PIER_TEST_DISTRIBUTION === '1' || env.PIER_NATIVE_SETUP === '1')
    node(['scripts/build-distributions.mjs']);
  // Core tests own isolated runtime manifests; extension tests own the built runtime manifest.
  // The Core selector wrapper starts Node with --test-concurrency=1 and rejects unknown files.
  if (standalone.length) node(['scripts/test.mjs', ...standalone]);
  if (extensions.length) {
    env.PIER_RUNTIME_CONFIG = configuration;
    node(['scripts/test.mjs', ...extensions]);
  }
} finally {
  await rm(sandbox, { force: true, recursive: true });
}
