import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function parseArgs(argv) {
  let json = false;
  let help = false;
  let codexBin;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--codex-bin') {
      const value = argv[++i];
      if (!value) throw new Error('--codex-bin requires a binary path');
      codexBin = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { json, help, codexBin };
}

function registerWorkspaceAliases() {
  const coreRoot = resolve(root, process.env.PIER_CORE_DIR ?? '../pier');
  const corePkgDir = join(coreRoot, 'packages/core');
  const coreManifestPath = join(corePkgDir, 'package.json');
  let coreManifest;
  try {
    coreManifest = JSON.parse(readFileSync(coreManifestPath, 'utf8'));
  } catch {
    throw new Error(
      `Missing @ai-pier/core at ${coreManifestPath}. Set PIER_CORE_DIR to the core repository path.`,
    );
  }

  const aliases = new Map();
  for (const [key, entry] of Object.entries(coreManifest.exports ?? {})) {
    const target = typeof entry === 'string' ? entry : entry?.import;
    if (typeof target !== 'string') continue;
    const specifier = key === '.' ? coreManifest.name : `${coreManifest.name}${key.slice(1)}`;
    aliases.set(specifier, pathToFileURL(join(corePkgDir, target)).href);
  }
  aliases.set(
    '@ai-pier/codex-runtime/launch',
    pathToFileURL(join(root, 'packages/codex-runtime/launch.js')).href,
  );
  aliases.set(
    '@ai-pier/codex-runtime/protocol',
    pathToFileURL(join(root, 'packages/codex-runtime/protocol.js')).href,
  );

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const mapped = aliases.get(specifier);
      if (mapped) return { shortCircuit: true, url: mapped };
      return nextResolve(specifier, context);
    },
  });
}

let parsed;
try {
  parsed = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

if (parsed.help) {
  console.log('Usage: node scripts/verify-codex-fidelity.mjs [--json] [--codex-bin <path>]');
  console.log(
    'Runs zero-token, zero-network Codex protocol fidelity checks in an isolated temporary CODEX_HOME.',
  );
  console.log(
    'Always fails closed (non-zero exit code) if codex CLI is missing or any gate fails.',
  );
  process.exit(0);
}

function formatReport(report) {
  const lines = [
    `Codex Protocol Fidelity Gate: ${report.passed ? 'PASS' : 'FAIL'}`,
    `  codexVersion:    ${report.codexVersion || '(unavailable)'}`,
    `  referenceModel:  ${report.referenceModel || '(none)'} (${report.bundledModelCount} bundled models)`,
    `  nativeBytes:     ${report.nativeBytes}`,
    `  proxyBytes:      ${report.proxyBytes} (deltaPct=${report.deltaPct}%, maxAbsDeltaPct=${report.maxAbsDeltaPct}%)`,
    `  hasCodeMode:     ${report.hasCodeMode}`,
    `  pollutionImmune: ${report.pollutionImmune}`,
    `  nonGptValid:     ${report.nonGptValid}`,
  ];
  for (const item of [...report.cases, ...(report.pollutedCase ? [report.pollutedCase] : [])]) {
    lines.push(
      `  case [${item.label}]: slug=${item.slug} bytes=${item.proxyBytes} delta=${item.deltaPct}% codeMode=${item.hasCodeMode} policy=${item.catalogPolicy.valid}`,
    );
  }
  if (report.nonGpt) {
    lines.push(
      `  nonGpt: slug=${report.nonGpt.slug} bytes=${report.nonGpt.bytes} policy=${report.nonGpt.catalogPolicy.valid}`,
    );
  }
  for (const err of report.errors) lines.push(`  ERROR: ${err}`);
  return lines.join('\n');
}

registerWorkspaceAliases();

const { runCodexProtocolFidelityCheck } =
  await import('../packages/codex/src/protocol-fidelity.ts');

const report = await runCodexProtocolFidelityCheck({
  ...(parsed.codexBin ? { codexBin: parsed.codexBin } : {}),
});

if (parsed.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(`${formatReport(report)}\n`);
}

process.exitCode = report.passed ? 0 : 1;
