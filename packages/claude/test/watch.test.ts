import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { appendFile, mkdir, mkdtemp, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { NativeChange } from '@ai-pier/core';
import { createClaudeAdapter, createClaudeCompatibleAdapter } from '../src/index.ts';
import { observeClaude } from '../src/watch.ts';

test(
  'observes main transcript and process changes without replaying old history or subagent files',
  { timeout: 15_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-claude-watch-'));
    const profile = join(dir, 'profile');
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = profile;
    let close: (() => void) | undefined;
    t.after(async () => {
      close?.();
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
      await rm(dir, { recursive: true, force: true });
    });
    const id = randomUUID(),
      existing = randomUUID(),
      nestedId = randomUUID();
    const project = join(profile, 'projects', 'project');
    const nested = join(project, existing, 'subagents');
    const statuses = join(profile, 'sessions');
    await mkdir(nested, { recursive: true });
    await mkdir(statuses, { recursive: true });
    await writeFile(join(project, existing + '.jsonl'), '{}\n');
    const record = join(statuses, '123.json');
    const reg = { pid: 123, startedAt: 1000, sessionId: existing };
    await writeFile(record, JSON.stringify(reg));
    const cli = join(dir, 'claude.mjs');
    await writeFile(
      cli,
      '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(JSON.stringify([reg])) + ');\n',
      { mode: 0o700 },
    );
    const bus = new EventEmitter();
    const emitted: NativeChange[] = [];
    close = await createClaudeAdapter({ executable: cli }).observe!((hint) => {
      emitted.push(hint);
      bus.emit(hint.nativeId, hint.scope);
    });
    assert.equal(emitted.length, 0);
    const file = join(project, id + '.jsonl');
    async function expectChange(
      nativeId: string,
      action: () => Promise<void>,
      scope: NativeChange['scope'] = 'session',
    ) {
      const event = once(bus, nativeId);
      await action();
      assert.deepEqual(await event, [scope]);
    }
    await writeFile(join(nested, nestedId + '.jsonl'), '{}\n');
    await expectChange(id, () => writeFile(file, '{}\n'));
    await expectChange(
      id,
      () =>
        appendFile(file, JSON.stringify({ type: 'custom-title', customTitle: 'rename' }) + '\n'),
      'messages',
    );
    await expectChange(id, () => unlink(file));
    await expectChange(existing, () =>
      writeFile(record, JSON.stringify({ ...reg, status: 'busy' })),
    );
    await expectChange(existing, () => unlink(record));
    assert.ok(emitted.every((hint) => hint.nativeId !== nestedId));
  },
);

test(
  'only newly persisted terminal records on the main branch emit once',
  { timeout: 15_000 },
  async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'pier-claude-terminal-'));
    const project = join(profile, 'projects', 'project');
    await mkdir(project, { recursive: true });
    const nativeId = randomUUID();
    const file = join(project, nativeId + '.jsonl');
    let parentUuid: string | null = null;
    function line(type: string, uuid: string, stop?: string, failed = false) {
      const record = {
        type,
        uuid,
        parentUuid,
        sessionId: nativeId,
        cwd: profile,
        isSidechain: false,
        timestamp: new Date().toISOString(),
        message: { role: type, content: '中文\u2028text', stop_reason: stop },
        isApiErrorMessage: failed,
      };
      parentUuid = uuid;
      return JSON.stringify(record) + '\r\n';
    }
    const pending = randomUUID();
    await writeFile(
      file,
      line('user', randomUUID()) +
        line('assistant', randomUUID(), 'end_turn') +
        line('user', pending) +
        line('assistant', randomUUID(), 'tool_use'),
    );
    const adapter = createClaudeCompatibleAdapter({
      agent: 'claude',
      profile,
      executable: 'claude',
      env: process.env,
      permissionMode: 'manual',
      inventory: async () => ({ sessions: new Map(), reportsStatus: true }),
    });
    const bus = new EventEmitter();
    const events: NativeChange[] = [];
    const close = await adapter.observe!((change) => {
      if (change.transition) events.push(change);
      bus.emit(change.transition?.type ?? 'hint');
    });
    t.after(async () => {
      close();
      await adapter.close!();
      await rm(profile, { recursive: true, force: true });
    });
    async function append(rows: string, expected: string) {
      const hint = once(bus, expected);
      await appendFile(file, rows);
      await hint;
    }
    const rename =
      JSON.stringify({ type: 'custom-title', sessionId: nativeId, customTitle: 'new' }) + '\n';
    await append(rename, 'hint');
    assert.deepEqual(events, []);
    const failed = randomUUID();
    await append(line('assistant', randomUUID(), 'end_turn'), 'turn.completed');
    await append(
      line('user', failed) + line('assistant', randomUUID(), 'end_turn', true),
      'turn.failed',
    );
    assert.deepEqual(
      events.map(({ nativeId, changedTurn, transition }) => [nativeId, changedTurn, transition]),
      [
        [nativeId, pending, { type: 'turn.completed', turnId: pending }],
        [nativeId, failed, { type: 'turn.failed', turnId: failed }],
      ],
    );
  },
);

test(
  'advances the terminal baseline after each scan and resets it on rewrite',
  { timeout: 15_000 },
  async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'pier-claude-baseline-'));
    const project = join(profile, 'projects', 'project');
    await mkdir(project, { recursive: true });
    const nativeId = randomUUID();
    const file = join(project, nativeId + '.jsonl');
    const initial = '{"type":"user"}\n';
    await writeFile(file, initial);
    const initialSize = (await stat(file)).size;
    const calls: Array<{ id: string; baseline: number }> = [];
    const terminals = async (id: string, baseline: number) => {
      calls.push({ id, baseline });
      return [];
    };
    const observer = await observeClaude(
      profile,
      async () => ({ sessions: new Map(), reportsStatus: true }),
      terminals,
      () => {},
    );
    t.after(async () => {
      observer.close();
      await rm(profile, { recursive: true, force: true });
    });
    const waitFor = async (predicate: () => boolean, label: string) => {
      for (let index = 0; index < 250; index++) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail(`timed out waiting for ${label}; calls=${JSON.stringify(calls)}`);
    };
    await appendFile(file, '{"type":"assistant"}\n');
    await waitFor(() => calls.length >= 1, 'first scan');
    assert.equal(calls[0]!.baseline, initialSize);
    const afterFirstAppend = (await stat(file)).size;

    await appendFile(file, '{"type":"assistant-two"}\n');
    await waitFor(
      () => calls.some((call) => call.baseline === afterFirstAppend),
      'advanced baseline on second scan',
    );

    // A rewrite that shrinks the file must not leave the high-water mark above
    // the new records, otherwise low-offset terminals would be filtered forever.
    await writeFile(file, initial);
    await waitFor(() => calls.some((call) => call.baseline === 0), 'baseline reset on rewrite');
  },
);
