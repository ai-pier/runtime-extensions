import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Adapter, NativeChange, PierMcpAccess, Receipt } from '@ai-pier/core';
import extension from '../src/extension.ts';

export const script = fileURLToPath(new URL('./agent.mjs', import.meta.url));
export const raw = 'opencode:proj/sess.1';
export const mapped = 'acp_' + createHash('sha256').update(raw).digest('hex').slice(0, 32);
export const image = { mediaType: 'image/png', data: 'YWJj' } as const;

interface Frame {
  id?: number | string;
  pid?: number;
  method?: string;
  params: Record<string, unknown>;
  result?: unknown;
}

export async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-acp-'));
  const adapters = new Set<Adapter>();
  const grants = new Map<string, PierMcpAccess>();
  t.after(async () => {
    for (const adapter of adapters) await adapter.close!();
    await rm(dir, { recursive: true, force: true });
  });
  for (const name of ['gemini', 'opencode']) {
    await copyFile(script, join(dir, name));
    await chmod(join(dir, name), 0o700);
  }

  async function mount(name: string, options: Record<string, unknown>) {
    const profile = join(dir, name);
    const data = join(profile, 'data');
    await mkdir(data, { recursive: true });
    await writeFile(join(data, 'trace.jsonl'), '');
    const mcpCalls: Array<{
      kind: 'servers' | 'remember';
      access: PierMcpAccess;
      key?: string;
      scope?: { nativeId?: string; requestId?: string };
    }> = [];
    const { id, label } = extension.identify(options);
    const binding = await extension.create({
      env: { PATH: dir + delimiter + dirname(process.execPath) },
      stateDir: join(dir, 'state'),
      options: { profile, ...options },
      sessionMcp: (source) => ({
        servers: (access, scope) => {
          mcpCalls.push({ kind: 'servers', access, scope });
          return {
            pier: { command: 'pier', args: ['mcp'], env: { ACCESS: access } },
          };
        },
        remember: (key, access, scope) => {
          mcpCalls.push({ kind: 'remember', key, access, scope });
          grants.set(source + '/' + key, access);
        },
        access: (key) => grants.get(source + '/' + key),
      }),
    });
    const { adapter } = binding;
    adapters.add(adapter);
    assert.equal(adapter.agent, id);
    const changes: NativeChange[] = [];
    await adapter.observe!((change) => changes.push(change));
    return {
      ...binding,
      label,
      profile,
      data,
      changes,
      mcpCalls,
      launch: JSON.parse(readFileSync(join(data, 'launch.json'), 'utf8')),
      frames(method?: string): Frame[] {
        const text = readFileSync(join(data, 'trace.jsonl'), 'utf8').trim();
        if (!text) return [];
        return text
          .split('\n')
          .map((line): Frame => JSON.parse(line))
          .filter((frame) => frame.method === method);
      },
      async finished(receipt: Receipt, type = 'turn.completed') {
        assert.ok(receipt.turnId);
        await t.waitFor(
          () =>
            assert.ok(
              changes.some(
                ({ transition }) =>
                  transition?.type === type && transition.turnId === receipt.turnId,
              ),
            ),
          { interval: 10 },
        );
      },
      async close() {
        await adapter.close!();
        adapters.delete(adapter);
      },
    };
  }
  return { dir, mount };
}
