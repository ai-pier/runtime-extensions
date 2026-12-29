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
      { effort: 'high' },
      { permissionMode: 'full-access' },
      { provider: 'proxy-1' },
      { serviceTier: 'priority' } as ReplySettings,
    ]) {
      await assert.rejects(adapter.send('s', 'hello', [], settings), {
        code: 'reply_settings_unavailable',
        status: 409,
      });
    }
  } finally {
    await adapter.close?.();
    await f.close();
  }
});
