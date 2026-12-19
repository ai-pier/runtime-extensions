import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createProfileReader } from '../src/profile-reader.ts';

const crashingOnceWorker = `
import { parentPort, workerData } from 'node:worker_threads';
import { existsSync, writeFileSync } from 'node:fs';
const marker = workerData + '/worker-started';
if (!existsSync(marker)) {
  writeFileSync(marker, String(process.pid));
  process.exit(1);
}
parentPort.on('message', (message) => {
  if (message.method === 'list') {
    parentPort.postMessage({ requestId: message.requestId, ok: true, value: { sessions: [] } });
  }
});
`;

test('profile reader restarts with backoff after a worker crash instead of staying stopped', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-reader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workerFile = join(dir, 'fake-worker.mjs');
  await writeFile(workerFile, crashingOnceWorker);

  const reader = createProfileReader(dir, {
    workerEntry: pathToFileURL(workerFile).href,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
  });
  t.after(() => reader.close());

  await assert.rejects(reader.list(), { code: 'source_unavailable' });

  let sessions: unknown;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      sessions = await reader.list();
      break;
    } catch (error) {
      if (attempt === 49) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  assert.deepEqual(sessions, { sessions: [] });
});

test('profile reader close() terminates the worker and rejects later requests', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-reader-close-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workerFile = join(dir, 'fake-worker.mjs');
  await writeFile(
    workerFile,
    `import { parentPort } from 'node:worker_threads'; setInterval(() => {}, 1000); parentPort.on('message', () => {});`,
  );
  const reader = createProfileReader(dir, { workerEntry: pathToFileURL(workerFile).href });
  await reader.close();
  await assert.rejects(reader.list(), { code: 'source_unavailable' });
});
