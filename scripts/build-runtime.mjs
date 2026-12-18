import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

export async function buildRuntime({
  root,
  core,
  contractDirectory,
  common,
  id,
  entries,
  exports: pkgExports = './index.js',
  version,
  dependencies,
  pack,
  namespace = '@ai-pier',
  publishConfig,
  repository,
  homepage,
  bugs,
  readme,
}) {
  const contracts = contractDirectory ?? join(core, 'packages/core');
  const contract = JSON.parse(await readFile(join(contracts, 'package.json'), 'utf8'));
  const outdir = join(root, 'dist', id);
  const aliases = Object.fromEntries(
    Object.entries(contract.exports).map(([key, entry]) => {
      const path = typeof entry === 'string' ? entry : entry.import;
      if (typeof path !== 'string')
        throw new Error('Core contract export has no import entry: ' + key);
      return [key === '.' ? contract.name : contract.name + key.slice(1), join(contracts, path)];
    }),
  );
  aliases['@ai-pier/adapter-claude/compatible'] = join(common, 'packages/claude/src/index.ts');
  aliases['@ai-pier/adapter-acp/core'] = join(common, 'packages/acp/src/core.ts');
  for (const entry of ['launch', 'protocol'])
    aliases['@ai-pier/codex-runtime/' + entry] = join(
      common,
      'packages/codex-runtime',
      entry + '.js',
    );

  await build({
    absWorkingDir: root,
    entryPoints: Object.fromEntries(
      Object.entries(entries).map(([name, file]) => [name, resolve(root, file)]),
    ),
    outdir,
    alias: aliases,
    external: Object.keys(dependencies),
    banner: {
      js: "import { createRequire as pierRequire } from 'node:module'; const require = pierRequire(import.meta.url);",
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
  });
  const packageVersion = process.env.PIER_PACKAGE_VERSION?.trim() || version || contract.version;
  const packageRepository = repository ?? {
    type: 'git',
    url: 'https://github.com/ai-pier/runtime-extensions.git',
    directory: 'packages/' + (id === 'agy-app' ? 'agy' : id),
  };
  const packageHomepage = homepage ?? 'https://github.com/ai-pier/runtime-extensions#readme';
  const packageBugs = bugs ?? {
    url: 'https://github.com/ai-pier/runtime-extensions/issues',
  };
  await writeFile(
    join(outdir, 'package.json'),
    JSON.stringify(
      {
        name: namespace + '/runtime-' + id,
        version: packageVersion,
        license: 'MIT',
        type: 'module',
        repository: packageRepository,
        homepage: packageHomepage,
        bugs: packageBugs,
        exports: pkgExports,
        dependencies,
        engines: { node: '>=24.12' },
        ...(publishConfig && { publishConfig }),
      },
      null,
      2,
    ) + '\n',
  );
  const licensePath = join(root, 'LICENSE');
  if (existsSync(licensePath)) {
    await copyFile(licensePath, join(outdir, 'LICENSE'));
  }
  const readmePath = readme
    ? resolve(root, readme)
    : join(root, 'packages', id === 'agy-app' ? 'agy' : id, 'README.md');
  if (existsSync(readmePath)) await copyFile(readmePath, join(outdir, 'README.md'));
  const noticePath = join(root, 'packages', id, 'NOTICE');
  if (existsSync(noticePath)) await copyFile(noticePath, join(outdir, 'NOTICE'));
  const upstreamLicensePath = join(root, 'packages', id, 'UPSTREAM-LICENSE');
  if (existsSync(upstreamLicensePath))
    await copyFile(upstreamLicensePath, join(outdir, 'UPSTREAM-LICENSE'));
  if (pack) {
    const destination = join(root, 'dist', 'packages');
    await mkdir(destination, { recursive: true });
    execFileSync('npm', ['pack', '--quiet', '--pack-destination', destination], {
      cwd: outdir,
      stdio: 'inherit',
    });
  }
}
