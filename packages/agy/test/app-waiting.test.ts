import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgyAppAdapter } from '../src/app.ts';
import { readTranscriptWaitItems } from '../src/wait-tracker.ts';
import { seedAppDb } from './app-fixture.ts';

test('an idle main turn with a background task stays idle across catalog and detail reads', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'app-wait-'));
  const profile = join(root, 'antigravity');
  const id = randomUUID();
  const logs = join(profile, 'brain', id, '.system_generated', 'logs');
  const file = join(logs, 'transcript_full.jsonl');
  await mkdir(logs, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = id + '/task-1';
  const updatedAt = '2026-01-01T00:01:00.000Z';
  const row = { id, cwd: root, title: 'Build', updatedAt, notFullyIdle: 1 };
  seedAppDb(profile, [row]);
  await writeFile(
    file,
    [
      { step_index: 0, type: 'USER_INPUT', content: 'Build' },
      {
        step_index: 1,
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: ' + task,
      },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'In progress' },
    ]
      .map((entry) => JSON.stringify({ created_at: updatedAt, ...entry }) + '\n')
      .join(''),
  );

  const adapter = createAgyAppAdapter({
    profile,
    watchFiles: false,
    checkWriters: async () => new Set([id]),
  });
  t.after(() => adapter.close?.());
  for (let pass = 0; pass < 3; pass++) {
    const [listed] = await adapter.list();
    const lookup = await adapter.lookup(id);
    const { session } = await adapter.read(id);
    assert.equal(listed.activity?.state, 'idle');
    assert.deepEqual(
      listed.activity?.waiting?.map((item) => item.id),
      [task],
    );
    assert.deepEqual(listed.activity, lookup.activity);
    assert.deepEqual(listed.activity, session.activity);
  }

  seedAppDb(profile, [{ ...row, status: 'CASCADE_RUN_STATUS_RUNNING' }]);
  assert.equal((await adapter.list())[0].activity?.state, 'running');
  await appendFile(
    file,
    JSON.stringify({
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      content: 'sender=' + task,
    }) + '\n',
  );
  assert.deepEqual((await adapter.list())[0].activity, { state: 'running' });
  seedAppDb(profile, [{ ...row, notFullyIdle: 0 }]);
  assert.deepEqual((await adapter.list())[0].activity, { state: 'idle' });
  assert.deepEqual((await adapter.lookup(id)).activity, { state: 'idle' });
});

test('unchanged transcript receipts expire on the timer deadline', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'timer-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const id = randomUUID();
  const logs = join(profile, 'brain', id, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  const start = Date.parse('2026-01-01T00:00:00Z');
  await writeFile(
    join(logs, 'transcript_full.jsonl'),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: new Date(start).toISOString(),
      tool_calls: [{ name: 'schedule', args: { DurationSeconds: 1, Prompt: 'Wake up' } }],
    }) + '\n',
  );
  const open = await readTranscriptWaitItems(profile, id, start);
  assert.deepEqual(
    open.map((item) => item.kind),
    ['timer'],
  );
  assert.equal(await readTranscriptWaitItems(profile, id, start + 999), open);
  assert.deepEqual(await readTranscriptWaitItems(profile, id, start + 1000), []);
});
