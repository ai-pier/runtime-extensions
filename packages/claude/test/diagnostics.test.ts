import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resumeClaude } from '../src/native.ts';

test('native authentication rejection before initialization is distinguished from an uncertain delivery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-auth-diagnostic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'claude');
  await writeFile(
    executable,
    '#!/usr/bin/env node\nprocess.stderr.write("Not logged in · Please run /login\\n"); process.exit(1);\n',
  );
  await chmod(executable, 0o700);
  const session = {
    nativeId: 'same-native-session',
    cwd: dir,
    title: '',
    updatedAt: new Date().toISOString(),
  };
  await assert.rejects(
    resumeClaude(
      { agent: 'claude', permissionMode: 'manual', executable, env: process.env },
      session,
      'hello',
    ),
    {
      code: 'claude_auth_required',
      status: 422,
    },
  );
  await writeFile(
    executable,
    '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"system",subtype:"init",session_id:"same-native-session"})); process.stderr.write("Not logged in\\n"); process.exit(1);\n',
  );
  await assert.rejects(
    resumeClaude(
      { agent: 'claude', permissionMode: 'manual', executable, env: process.env },
      session,
      'hello',
    ),
    {
      code: 'delivery_unknown',
    },
  );
});
