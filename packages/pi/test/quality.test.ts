import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { z } from 'zod';
import extension from '../src/extension.ts';
import { probePiCli, resolvePiLaunch, validatePiVersion } from '../src/cli.ts';

const root = resolve(process.cwd());
const sourceRoot = join(root, 'packages', 'pi', 'src');
const approvedImports = new Set([
  'split2',
  'zod',
  'chokidar',
  '@ai-pier/core',
  '@ai-pier/core/local',
  '@ai-pier/core/runtime',
]);
const publicUrlHosts = new Set(['github.com', 'registry.npmjs.org']);

async function productionFiles(directory: string): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await productionFiles(path)));
    else if (/\.[cm]?tsx?$/.test(entry.name)) result.push(path);
  }
  return result.sort();
}

function visit(node: ts.Node, check: (node: ts.Node) => void): void {
  check(node);
  ts.forEachChild(node, (child) => visit(child, check));
}

test('Pi production sources are bounded, strictly typed and have only public dependencies', async () => {
  const files = await productionFiles(sourceRoot);
  assert.ok(files.length >= 8, 'Pi responsibilities must remain separate modules.');
  for (const file of files) {
    const label = relative(root, file);
    const text = await readFile(file, 'utf8');
    assert.ok(
      text.trimEnd().split('\n').length <= 600,
      `${label}: production source exceeds 600 lines.`,
    );
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    visit(source, (node) => {
      assert.notEqual(node.kind, ts.SyntaxKind.AnyKeyword, `${label}: unsafe type keyword.`);
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const name = node.moduleSpecifier.text;
        assert.ok(
          name.startsWith('./') || name.startsWith('node:') || approvedImports.has(name),
          `${label}: unapproved dependency ${name}.`,
        );
      }
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'shell') {
        assert.notEqual(
          node.initializer.kind,
          ts.SyntaxKind.TrueKeyword,
          `${label}: shell execution is not a safe native RPC transport.`,
        );
      }
      if (ts.isStringLiteral(node)) {
        if (/^https?:\/\//i.test(node.text)) {
          const url = new URL(node.text);
          assert.equal(url.protocol, 'https:', `${label}: public references require HTTPS.`);
          assert.ok(
            publicUrlHosts.has(url.hostname),
            `${label}: an endpoint must be a declared public reference.`,
          );
          assert.equal(url.username + url.password, '', `${label}: URL credentials are forbidden.`);
        }
        assert.notEqual(
          node.text,
          '--\u0061\u0070\u0070\u0072\u006f\u0076\u0065',
          `${label}: project trust cannot be silently approved.`,
        );
        assert.notEqual(
          node.text,
          '\u006a\u0073\u006f\u006e\u0072\u0070\u0063',
          `${label}: native Pi type records must not be replaced by another protocol.`,
        );
      }
    });
  }
});

test('Pi extension and setup exports conform to the public runtime contract', () => {
  assert.equal(extension.protocolVersion, 1);
  assert.equal(extension.id, 'pi');
  assert.equal(extension.label, 'Pi');
  assert.equal(typeof extension.create, 'function');
  assert.equal(typeof probePiCli, 'function');
  assert.equal(typeof resolvePiLaunch, 'function');
  assert.equal(validatePiVersion('1.10.0'), '1.10.0');
  assert.throws(
    () =>
      extension.create({
        env: {},
        options: {},
        sessionMcp() {
          throw new Error('A missing durable state dependency must fail before MCP access.');
        },
      }),
    /stateDir/,
  );
});

const packageSchema = z.object({
  name: z.literal('@ai-pier/runtime-pi'),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  private: z.literal(true),
  license: z.literal('MIT'),
  type: z.literal('module'),
  exports: z
    .object({ '.': z.literal('./src/extension.ts'), './cli': z.literal('./src/cli.ts') })
    .strict(),
  dependencies: z.record(z.string(), z.string()),
});

function declaredArray(source: ts.SourceFile, name: string): string[] {
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        !ts.isIdentifier(declaration.name) ||
        declaration.name.text !== name ||
        !declaration.initializer ||
        !ts.isArrayLiteralExpression(declaration.initializer)
      )
        continue;
      return declaration.initializer.elements.map((element) => {
        assert.ok(
          ts.isStringLiteral(element),
          `Build ${name} must contain literal runtime targets.`,
        );
        return element.text;
      });
    }
  }
  throw new Error(`Build target declaration not found: ${name}`);
}

test('Pi package and unified runtime builder declare independent runtime and CLI entry exports', async () => {
  const raw: unknown = JSON.parse(
    await readFile(join(root, 'packages', 'pi', 'package.json'), 'utf8'),
  );
  const manifest = packageSchema.parse(raw);
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    '@ai-pier/core',
    'chokidar',
    'split2',
    'zod',
  ]);
  await readFile(join(root, 'LICENSE'), 'utf8');
  await readFile(join(root, 'packages', 'pi', 'README.md'), 'utf8');
  for (const entry of Object.values(manifest.exports))
    await readFile(join(root, 'packages', 'pi', entry), 'utf8');
  const text = await readFile(join(root, 'scripts', 'build.mjs'), 'utf8');
  const source = ts.createSourceFile(
    'build.mjs',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  assert.ok(declaredArray(source, 'allTargets').includes('pi'));
  assert.ok(declaredArray(source, 'defaultPackTargets').includes('pi'));
  assert.match(text, /from ['"]\.\/build-runtime\.mjs['"]/);
  assert.match(text, /cli:\s*['"]packages\/pi\/src\/cli\.ts['"]/);
  assert.match(text, /['"]\.\/cli['"]:\s*['"]\.\/cli\.js['"]/);
  assert.match(text, /['"]\.['"]:\s*['"]\.\/index\.js['"]/);
});
