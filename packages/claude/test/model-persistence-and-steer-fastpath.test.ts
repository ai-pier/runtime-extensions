import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClaudeCompatibleAdapter } from '../src/index.ts';

function claudeStubScript(logPath: string) {
  return `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('  --model <model>\\n  --effort <effort>\\n');
  process.exit(0);
}
const profile = process.env.CLAUDE_CONFIG_DIR;
const logPath = ${JSON.stringify(logPath)};
const sessionId = args[args.indexOf('--resume') + 1];
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'default-fallback-model';
appendFileSync(logPath, JSON.stringify({ pid: process.pid, args, model }) + '\\n');

const sessionsDir = join(profile, 'sessions');
mkdirSync(sessionsDir, { recursive: true });
writeFileSync(join(sessionsDir, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId, startedAt: Date.now() }));

const rl = createInterface({ input: process.stdin });
let holdTimer;
let currentRootId;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.type !== 'user') return;
  const uuid = frame.uuid || 'u-' + Date.now();
  const text = Array.isArray(frame.message?.content) ? frame.message.content.map((c) => c.text || '').join('') : '';
  if (!currentRootId) {
    currentRootId = uuid;
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'user', uuid, session_id: sessionId, isReplay: true, message: frame.message }) + '\\n');
    const delay = text.includes('hold') ? 2000 : 10;
    holdTimer = setTimeout(() => {
      process.stdout.write(JSON.stringify({ type: 'assistant', uuid: 'a-' + uuid, session_id: sessionId, message: { role: 'assistant', model, content: [{ type: 'text', text: 'done:' + model }] } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: sessionId, user_message_uuid: currentRootId, is_error: false }) + '\\n');
      currentRootId = undefined;
    }, delay);
  } else {
    process.stdout.write(JSON.stringify({ type: 'user', uuid, session_id: sessionId, isReplay: true, message: frame.message }) + '\\n');
    if (text.includes('finish') && holdTimer) {
      clearTimeout(holdTimer);
      process.stdout.write(JSON.stringify({ type: 'assistant', uuid: 'a-' + uuid, session_id: sessionId, message: { role: 'assistant', model, content: [{ type: 'text', text: 'steered:' + text }] } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: sessionId, user_message_uuids: [currentRootId, uuid], is_error: false }) + '\\n');
      currentRootId = undefined;
    }
  }
});
`;
}

test('Claude restores persisted model from transcript after restart and forwards --model on resume', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-restart-model-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile');
  const cwd = join(dir, 'workspace');
  const project = join(profile, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(join(profile, 'sessions'), { recursive: true });

  const nativeId = randomUUID();
  const spawnLog = join(dir, 'spawns.jsonl');
  const executable = join(dir, 'claude-stub.mjs');
  await writeFile(executable, claudeStubScript(spawnLog));
  await chmod(executable, 0o755);

  // Seed persisted JSONL transcript written before restart with a non-default model
  const persistedModel = 'claude-opus-4-6';
  const at = '2026-12-30T10:00:00.000Z';
  await writeFile(
    join(project, `${nativeId}.jsonl`),
    [
      {
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        timestamp: at,
        cwd,
        sessionId: nativeId,
        isSidechain: false,
        message: { role: 'user', content: 'Previous turn before restart' },
      },
      {
        type: 'assistant',
        uuid: randomUUID(),
        parentUuid: null,
        timestamp: at,
        cwd,
        sessionId: nativeId,
        isSidechain: false,
        message: {
          role: 'assistant',
          model: persistedModel,
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Previous reply on opus' }],
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  // Fresh adapter simulating Pier restart (empty in-memory rememberedSettings)
  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    env: { PATH: process.env.PATH },
    permissionMode: 'manual',
    inventory: async () => ({ sessions: new Map(), reportsStatus: false }),
  });
  t.after(() => adapter.close?.());

  const coldDetail = await adapter.read(nativeId);
  assert.equal(coldDetail.lastReplyModel, persistedModel);
  assert.equal(coldDetail.replySelection?.model, persistedModel);

  // Plain follow-up after restart without explicit settings must preserve --model
  const turn1Req = randomUUID();
  await adapter.send(nativeId, 'hold-turn after restart', [], undefined, { requestId: turn1Req });

  const spawns = (await readFile(spawnLog, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { pid: number; args: string[]; model: string });
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0]?.model, persistedModel);
  assert.ok(spawns[0]?.args.includes('--model'));
  assert.equal(spawns[0]?.args[spawns[0].args.indexOf('--model') + 1], persistedModel);

  // Steer fast path succeeds while turn is running without spawning a new process
  const steerReq = randomUUID();
  const steerReceipt = await adapter.send(nativeId, 'finish steer fast', [], undefined, {
    requestId: steerReq,
    delivery: { mode: 'steer', turnId: turn1Req },
  });
  assert.deepEqual(steerReceipt, {
    nativeId,
    turnId: turn1Req,
    clientMessageId: steerReq,
  });
});

test('Claude blocks implicit fallback to defaultModel when persisted history read fails after restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-model-read-fail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile');
  const cwd = join(dir, 'workspace');
  const project = join(profile, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(join(profile, 'sessions'), { recursive: true });

  const nativeId = randomUUID();
  const spawnLog = join(dir, 'spawns.jsonl');
  const executable = join(dir, 'claude-stub.mjs');
  await writeFile(executable, claudeStubScript(spawnLog));
  await chmod(executable, 0o755);

  const sessionFile = join(project, `${nativeId}.jsonl`);
  await writeFile(
    sessionFile,
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      timestamp: '2026-12-30T10:00:00.000Z',
      cwd,
      sessionId: nativeId,
      isSidechain: false,
      message: { role: 'user', content: 'Seed' },
    }) + '\n',
  );

  // Use a fresh adapter and prime lookup via an initial list/lookup, then make transcript unreadable
  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    env: { PATH: process.env.PATH },
    permissionMode: 'manual',
    inventory: async () => ({ sessions: new Map(), reportsStatus: false }),
  });
  t.after(() => adapter.close?.());

  // Make the transcript file unreadable right before sending without explicit settings.model
  // (when running as non-root, chmod 0o000 causes EACCES on read; also test corrupt/unreadable fallback)
  await adapter.list();
  await chmod(sessionFile, 0o000);
  t.after(() => chmod(sessionFile, 0o600).catch(() => {}));

  if (process.getuid?.() !== 0) {
    await assert.rejects(
      () => adapter.send(nativeId, 'follow-up without explicit model'),
      (err: unknown) =>
        err instanceof Error &&
        'code' in err &&
        ((err as { code?: string }).code === 'source_unavailable' ||
          (err as { code?: string }).code === 'not_found'),
    );
    await assert.rejects(
      () => adapter.replyModels!(nativeId),
      (err: unknown) => err instanceof Error,
    );
    // Verify Claude CLI was NEVER spawned with an implicit fallback model
    await assert.rejects(() => readFile(spawnLog, 'utf8'));
  }
});
