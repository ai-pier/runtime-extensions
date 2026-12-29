import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClaudeCompatibleAdapter } from '../src/index.ts';

test('Claude keeps canConfigureReply while running and gracefully recycles idle retained writer when effort or model changes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-claude-restart-effort-'));
  const profile = join(dir, 'profile');
  const project = join(profile, 'projects', 'workspace');
  const sessionsDir = join(profile, 'sessions');
  const executable = join(dir, 'claude-stub.mjs');
  const spawnLog = join(dir, 'spawns.jsonl');
  await mkdir(project, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nativeId = randomUUID();
  await writeFile(
    join(project, `${nativeId}.jsonl`),
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: nativeId,
      cwd: dir,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'seed' },
    }) + '\n',
  );

  await writeFile(
    executable,
    `#!/usr/bin/env node
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('  --model <model>  Model\\n  --effort <level>  Effort\\n  --permission-mode <mode>  Mode\\n');
  process.exit(0);
}
const sessionId = args[args.indexOf('--resume') + 1] || args[args.indexOf('--session-id') + 1];
const regFile = join(${JSON.stringify(sessionsDir)}, process.pid + '.json');
const cleanReg = () => { try { rmSync(regFile, { force: true }); } catch {} };
process.on('exit', cleanReg);
process.on('SIGTERM', () => { cleanReg(); process.exit(0); });
writeFileSync(regFile, JSON.stringify({ pid: process.pid, sessionId, cwd: process.cwd(), startedAt: Date.now() }));
appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ pid: process.pid, args }) + '\\n');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    if (frame.request?.subtype === 'initialize') {
      process.stdout.write(JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame.request_id,
          response: {
            models: [
              { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
              { value: 'claude-opus-4-6', displayName: 'Opus 4.6', supportsEffort: true, supportedEffortLevels: ['medium', 'high', 'max'] },
            ],
          },
        },
      }) + '\\n');
    }
    return;
  }
  if (frame.type !== 'user') return;
  const text = frame.message?.content?.[0]?.text || '';
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\\n');
  const uuid = frame.uuid || 'u-' + Date.now();
  appendFileSync(join(${JSON.stringify(project)}, sessionId + '.jsonl'), JSON.stringify({
    type: 'user',
    uuid,
    parentUuid: null,
    sessionId,
    cwd: process.cwd(),
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: text },
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'user', uuid, session_id: sessionId, isReplay: true }) + '\\n');
  const finish = () => {
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'success',
      session_id: sessionId,
      user_message_uuid: uuid,
      num_turns: 1,
    }) + '\\n');
  };
  if (text === 'hold-briefly') setTimeout(finish, 180);
  else finish();
});
`,
    { mode: 0o755 },
  );

  const adapter = createClaudeCompatibleAdapter({
    agent: 'claude',
    profile,
    executable,
    env: process.env,
    permissionMode: 'manual',
    inventory: async () => {
      const { readdir } = await import('node:fs/promises');
      const sessions = new Map<
        string,
        Array<{ pid: number; sessionId: string; cwd: string; startedAt: number }>
      >();
      for (const name of await readdir(sessionsDir)) {
        if (!name.endsWith('.json')) continue;
        try {
          const row = JSON.parse(await readFile(join(sessionsDir, name), 'utf8')) as {
            pid: number;
            sessionId: string;
            cwd: string;
            startedAt: number;
          };
          process.kill(row.pid, 0);
          const list = sessions.get(row.sessionId) ?? [];
          list.push(row);
          sessions.set(row.sessionId, list);
        } catch {
          // Process exited concurrently
        }
      }
      return { sessions, reportsStatus: true };
    },
  });
  t.after(() => adapter.close?.());

  const waitIdle = async () => {
    await t.waitFor(
      async () => {
        const d = await adapter.read(nativeId);
        assert.equal(d.session.activity?.state, 'idle');
      },
      { interval: 15, timeout: 5000 },
    );
  };

  // 1. Start a held turn with sonnet + low; verify canConfigureReply stays true while running
  const turn1Req = randomUUID();
  await adapter.send(
    nativeId,
    'hold-briefly',
    [],
    { model: 'claude-sonnet-4-6', effort: 'low' },
    { requestId: turn1Req },
  );
  const runningDetail = await adapter.read(nativeId);
  assert.equal(runningDetail.canConfigureReply, true);
  assert.equal(runningDetail.steerableTurnId, turn1Req);
  assert.equal(runningDetail.interruptibleTurnId, turn1Req);
  assert.deepEqual(runningDetail.replySelection, {
    model: 'claude-sonnet-4-6',
    effort: 'low',
  });

  // Steering with changed settings still fails closed
  await assert.rejects(
    adapter.send(
      nativeId,
      'steer-change',
      [],
      { effort: 'high' },
      { requestId: randomUUID(), delivery: { mode: 'steer', turnId: turn1Req } },
    ),
    { code: 'reply_settings_unavailable', status: 409 },
  );

  await waitIdle();

  const readWriterSpawns = async () =>
    (await readFile(spawnLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; args: string[] })
      .filter((entry) => entry.args.includes('--resume'));

  // 2. Same settings reuse the retained persistent process
  await adapter.send(nativeId, 'reuse same settings', [], undefined, { requestId: randomUUID() });
  await waitIdle();
  let spawns = await readWriterSpawns();
  assert.equal(spawns.length, 1, 'ordinary follow-up should reuse idle retained writer');

  // 3. Effort-only change cleanly stops old idle writer and respawns with preserved model + new effort
  await adapter.send(nativeId, 'raise effort', [], { effort: 'high' }, { requestId: randomUUID() });
  await waitIdle();
  spawns = await readWriterSpawns();
  assert.equal(spawns.length, 2, 'changing effort must recycle idle retained writer');
  assert.notEqual(spawns[1]?.pid, spawns[0]?.pid);
  assert.equal(spawns[1]?.args[spawns[1].args.indexOf('--model') + 1], 'claude-sonnet-4-6');
  assert.equal(spawns[1]?.args[spawns[1].args.indexOf('--effort') + 1], 'high');
  assert.deepEqual((await adapter.read(nativeId)).replySelection, {
    model: 'claude-sonnet-4-6',
    effort: 'high',
  });

  // 4. Model + effort change recycles again and updates replySelection + replyModels.current
  await adapter.send(
    nativeId,
    'switch model',
    [],
    { model: 'claude-opus-4-6', effort: 'max' },
    { requestId: randomUUID() },
  );
  await waitIdle();
  spawns = await readWriterSpawns();
  assert.equal(spawns.length, 3);
  assert.equal(spawns[2]?.args[spawns[2].args.indexOf('--model') + 1], 'claude-opus-4-6');
  assert.equal(spawns[2]?.args[spawns[2].args.indexOf('--effort') + 1], 'max');
  assert.deepEqual((await adapter.read(nativeId)).replySelection, {
    model: 'claude-opus-4-6',
    effort: 'max',
  });
  const models = await adapter.replyModels!(nativeId);
  assert.equal(models.current?.model, 'claude-opus-4-6');
  assert.equal(models.current?.effort, 'max');
});
