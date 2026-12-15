import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { appendFile, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { NativeChange } from '@ai-pier/core';
import { createClaudeAdapter } from '../src/index.ts';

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
