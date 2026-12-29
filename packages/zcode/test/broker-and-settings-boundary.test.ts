import assert from 'node:assert/strict';
import { chmod, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { ReplySettings } from '@ai-pier/core';
import extension from '../src/extension.ts';
import { createZCodeAdapter } from '../src/index.ts';
import { sqliteFixture } from './sqlite-fixture.ts';

test('ZCode declares broker hosting and fails closed on unsupported reply settings', async () => {
  assert.equal(extension.hosting, 'broker');

  const f = await sqliteFixture();
  const executable = join(f.root, 'zcode');
  await copyFile(new URL('./mock-zcode.mjs', import.meta.url), executable);
  await chmod(executable, 0o755);
  const adapter = createZCodeAdapter({
    dbPath: f.dbPath,
    executable,
    env: { PATH: process.env.PATH },
  });
  try {
    assert.equal(adapter.replyModels, undefined);
    assert.equal(adapter.createModels, undefined);
    const detail = await adapter.read('s');
    assert.equal(detail.canConfigureReply, undefined);

    for (const settings of [
      { model: 'any-model' },
      { model: '' },
      { effort: 'high' },
      { effort: null as unknown as string },
      { permissionMode: 'full-access' },
      { permissionMode: false as unknown as string },
      { provider: 'proxy-1' },
      { provider: '' },
      { serviceTier: 'priority' } as ReplySettings,
      { serviceTier: '' } as ReplySettings,
      { serviceTier: null } as unknown as ReplySettings,
      { disallowedTools: [] },
    ]) {
      await assert.rejects(adapter.create!(f.root, 'hello', [], settings), {
        code: 'reply_settings_unavailable',
        status: 409,
      });
      await assert.rejects(adapter.send('s', 'hello', [], settings), {
        code: 'reply_settings_unavailable',
        status: 409,
      });
      await assert.rejects(adapter.fork!('s', { settings }), {
        code: 'reply_settings_unavailable',
        status: 409,
      });
    }
  } finally {
    await adapter.close?.();
    await f.close();
  }
});
