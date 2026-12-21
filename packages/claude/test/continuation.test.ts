import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeStreamUpdate } from '@ai-pier/core';
import { createClaudeCompatibleAdapter, type Registration } from '../src/index.ts';

// Replay the observed stream-json boundaries with explicit stdin gates. No model or network.
const protocol = String.raw`#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv;
assert.ok(args.includes('--replay-user-messages'));
const session_id = args[args.indexOf('--resume')+1];
const file = 'projects/project/'+session_id+'.jsonl';
const registration = 'sessions/'+process.pid+'.json';
function register(status) {
  writeFileSync(registration,JSON.stringify({sessionId:session_id,pid:process.pid,startedAt:1,status}));
}
register('idle');
process.on('exit',()=>unlinkSync(registration));
function append(type,message,uuid=randomUUID()) {
  const prior=JSON.parse(readFileSync(file,'utf8').trim().split('\n').at(-1));
  appendFileSync(file,JSON.stringify({sessionId:session_id,cwd:process.cwd(),timestamp:new Date().toISOString(),
    isSidechain:false,parentUuid:prior.uuid,type,uuid,message})+'\n');
}
const emit=row=>console.log(JSON.stringify({session_id,...row}));
function init() {
  register('busy');
  emit({type:'system',subtype:'init'});
}
function replay(frame) {
  append('user',frame.message,frame.uuid);
  emit({...frame,isReplay:true});
}
function end() {
  register('idle');
  emit({type:'result',uuid:randomUUID(),subtype:'success',is_error:false});
}
let pending;
let mode;
for await(const line of createInterface({input:process.stdin})){
  const frame=JSON.parse(line);
  if(frame.type==='control_request'){
    assert.equal(frame.request.subtype,'interrupt');
    assert.ok(frame.request_id);
    const respond=(id,subtype)=>console.log(JSON.stringify({type:'control_response',response:{request_id:id,subtype}}));
    respond('other','error');
    respond(frame.request_id,mode==='deny'?'error':'success');
    writeFileSync('control',frame.request_id);
    if(mode==='deny'||mode==='hold') continue;
    if(mode==='eof')break;
    if(mode==='pipe'){
      process.stdout.end();
      setInterval(()=>process.exit(2),15000);
      continue;
    }
    append('user',{role:'user',content:'[Request interrupted by user for tool use]'});
    register('idle');
    emit({type:'result',uuid:randomUUID(),subtype:'error_during_execution',is_error:true});
    if(pending){
      if(mode==='reject-next'){
        emit({type:'result',subtype:'error_during_execution',is_error:true,num_turns:0,
          user_message_uuid:pending.uuid,errors:['Invalid input']});
        process.exitCode=1;
        break;
      }
      init();
      replay(pending);
      pending=undefined;
    }
    continue;
  }
  const action=frame.message.content[0].text;
  appendFileSync('writes',frame.uuid+'\n');
  if(action==='defer'){
    emit({...frame,session_id:'wrong'});
    emit({...frame,uuid:randomUUID()});
    pending=frame;
    writeFileSync('deferred',frame.uuid);
    continue;
  }
  if(action==='finish'){
    replay(frame);
    end();
    continue;
  }
  if(action==='more'){
    replay(frame);
    emit({type:'result',subtype:'success',user_message_uuid:'unrelated'});
    continue;
  }
  mode=action;
  init();
  if(mode==='stream-without-replay'){
    append('user',frame.message,frame.uuid);
    emit({type:'stream_event',event:{type:'message_start',message:{id:'m'}}});
    continue;
  }
  replay(frame);
  if(mode==='once')end();
}
process.stdin.destroy();
`;

async function setup(t: TestContext, mode = 'wait') {
  const dir = await mkdtemp(join(tmpdir(), 'pier-control-'));
  const sessions = join(dir, 'sessions');
  const project = join(dir, 'projects', 'project');
  await mkdir(project, { recursive: true });
  await mkdir(sessions);
  const executable = join(dir, 'protocol.mjs');
  await writeFile(executable, protocol, { mode: 0o700 });
  const nativeId = randomUUID();
  await writeFile(
    join(project, nativeId + '.jsonl'),
    JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      sessionId: nativeId,
      cwd: dir,
      timestamp: new Date().toISOString(),
      isSidechain: false,
      parentUuid: null,
      message: { role: 'user', content: 'seed' },
    }) + '\n',
  );
  const external: Registration[] = [];
  function registrations(): Registration[] {
    return readdirSync(sessions).map((name) =>
      JSON.parse(readFileSync(join(sessions, name), 'utf8')),
    );
  }
  function create() {
    return createClaudeCompatibleAdapter({
      agent: 'claude',
      profile: dir,
      executable,
      env: process.env,
      permissionMode: 'manual',
      inventory: async () => {
        const rows = registrations().concat(external);
        return {
          reportsStatus: false,
          sessions: rows.length ? new Map([[nativeId, rows]]) : new Map(),
        };
      },
    });
  }
  const adapter = create();
  const turnId = randomUUID();
  const updates: NativeStreamUpdate[] = [];
  const send = (text: string, requestId: string) =>
    adapter.send(nativeId, text, [], undefined, {
      requestId,
      onStream: (update) => updates.push(update),
    });
  const steer = (text: string, requestId: string, target: string = turnId) =>
    adapter.send(nativeId, text, [], undefined, {
      requestId,
      delivery: { mode: 'steer', turnId: target },
    });
  const read = () => adapter.read(nativeId);
  const stop = (id: string = turnId) => adapter.interrupt!(nativeId, id);
  const waitForFile = (name: string) =>
    t.waitFor(() => assert.ok(existsSync(join(dir, name))), { interval: 10 });
  t.after(async () => {
    await adapter.close!();
    await rm(dir, { recursive: true, force: true });
  });
  const receipt = await send(mode, turnId);
  assert.deepEqual(receipt, { nativeId, turnId, clientMessageId: turnId });
  await t.waitFor(async () => assert.equal((await read()).steerableTurnId, turnId), {
    interval: 10,
  });
  return {
    adapter,
    dir,
    nativeId,
    turnId,
    send,
    steer,
    stop,
    read,
    waitForFile,
    external,
    registrations,
    create,
    updates,
  };
}

test(
  'one writer acknowledges each steer by UUID before its shared result',
  { timeout: 10000 },
  async (t) => {
    const { adapter, dir, nativeId, turnId, steer, stop, read } = await setup(t);
    const detail = await read();
    assert.equal(adapter.supportsTurnDelivery, true);
    assert.deepEqual(detail.access, { mode: 'reply' });
    assert.equal(detail.interruptibleTurnId, turnId);
    assert.equal(detail.queueableTurnId, undefined);
    assert.equal(detail.canConfigureReply, undefined);
    await assert.rejects(stop(randomUUID()), { code: 'turn_changed' });
    await assert.rejects(steer('more', randomUUID(), randomUUID()), { code: 'turn_changed' });
    await assert.rejects(
      adapter.send(nativeId, 'queue', [], undefined, {
        requestId: randomUUID(),
        delivery: { mode: 'queue', turnId },
      }),
      { code: 'queue_unavailable' },
    );
    await assert.rejects(steer('more', turnId), { code: 'duplicate_request' });
    const first = randomUUID(),
      last = randomUUID();
    assert.deepEqual(await steer('more', first), { nativeId, turnId, clientMessageId: first });
    await assert.rejects(steer('more', first), { code: 'duplicate_request' });
    assert.equal((await read()).interruptibleTurnId, turnId);
    assert.deepEqual(await steer('finish', last), { nativeId, turnId, clientMessageId: last });
    await t.waitFor(
      async () => {
        const settled = await read();
        assert.equal(settled.steerableTurnId, undefined);
        assert.equal(settled.session.activity?.state, 'idle');
      },
      { interval: 10 },
    );
    assert.deepEqual(readFileSync(join(dir, 'writes'), 'utf8').trim().split('\n'), [
      turnId,
      first,
      last,
    ]);
    await assert.rejects(steer('late', randomUUID()), { code: 'turn_changed' });
  },
);

test(
  'only the live writer owns controls, a second registration or another adapter cannot take over',
  { timeout: 10000 },
  async (t) => {
    const { nativeId, turnId, steer, stop, read, external, create } = await setup(t);
    const other = create();
    try {
      const detail = await other.read(nativeId);
      assert.ok(detail.access.mode === 'read-only');
      assert.equal(detail.access.reasonCode, 'session_in_use');
      assert.equal(detail.steerableTurnId, undefined);
      assert.equal(detail.interruptibleTurnId, undefined);
      await assert.rejects(other.interrupt!(nativeId, turnId), { code: 'turn_changed' });
      await assert.rejects(
        other.send(nativeId, 'new', [], undefined, { requestId: randomUUID() }),
        { code: 'read_only' },
      );
    } finally {
      await other.close!();
    }
    external.push({ pid: process.pid, sessionId: nativeId });
    const locked = await read();
    assert.ok(locked.access.mode === 'read-only');
    assert.equal(locked.access.reasonCode, 'session_in_use');
    assert.equal(locked.interruptibleTurnId, undefined);
    assert.equal(locked.steerableTurnId, undefined);
    await assert.rejects(steer('more', randomUUID()), { code: 'read_only' });
    await assert.rejects(stop(), { code: 'read_only' });
    external.pop();
    await stop();
    assert.equal((await read()).session.activity?.state, 'idle');
  },
);

test(
  'interrupt waits for the matching control response and terminal, then reuses the idle writer',
  { timeout: 10000 },
  async (t) => {
    const { adapter, nativeId, turnId, stop, read, send, registrations, updates, create } =
      await setup(t);
    const pid = registrations()[0].pid;
    const transitions: string[] = [];
    const unsubscribe = await adapter.observe!((event) => {
      if (event.transition?.turnId === turnId) transitions.push(event.transition.type);
    });
    await stop();
    assert.deepEqual(transitions, ['turn.interrupted']);
    unsubscribe();
    const idle = await read();
    assert.equal(idle.session.activity?.state, 'idle');
    assert.equal(idle.access.mode, 'reply');
    assert.equal(idle.interruptibleTurnId, undefined);
    assert.equal(idle.steerableTurnId, undefined);
    assert.deepEqual(updates, [{ type: 'interrupted' }]);
    await assert.rejects(stop(), { code: 'turn_changed' });
    const next = randomUUID();
    assert.deepEqual(await send('once', next), {
      nativeId,
      turnId: next,
      clientMessageId: next,
    });
    await t.waitFor(async () => assert.equal((await read()).session.activity?.state, 'idle'), {
      interval: 10,
    });
    assert.equal(registrations()[0].pid, pid);
    await adapter.close!();
    const fresh = create();
    try {
      await assert.rejects(fresh.send(nativeId, 'once', [], undefined, { requestId: turnId }), {
        code: 'duplicate_request',
      });
      assert.equal(
        (await fresh.read(nativeId)).turns?.find((turn) => turn.id === turnId)?.status,
        'interrupted',
      );
    } finally {
      await fresh.close!();
    }
  },
);

test('a rejected interrupt leaves the running turn steerable', { timeout: 10000 }, async (t) => {
  const { turnId, stop, read, steer } = await setup(t, 'deny');
  await assert.rejects(stop(), { code: 'interrupt_failed' });
  assert.equal((await read()).steerableTurnId, turnId);
  await steer('finish', randomUUID());
  await t.waitFor(async () => assert.equal((await read()).session.activity?.state, 'idle'), {
    interval: 10,
  });
});

test(
  'a compatible CLI that streams after persisting user input admits without a user replay frame',
  { timeout: 10000 },
  async (t) => {
    const { turnId, read, stop } = await setup(t, 'stream-without-replay');
    assert.equal((await read()).interruptibleTurnId, turnId);
    await stop();
    assert.equal((await read()).session.activity?.state, 'idle');
  },
);

test(
  'a steer replayed after interrupt belongs to the next native run',
  { timeout: 10000 },
  async (t) => {
    const { nativeId, turnId, steer, waitForFile, stop, read } = await setup(t);
    const id = randomUUID();
    const pending = steer('defer', id);
    await waitForFile('deferred');
    await assert.rejects(steer('defer', id), { code: 'duplicate_request' });
    await stop();
    assert.deepEqual(await pending, { nativeId, turnId: id, clientMessageId: id });
    assert.equal((await read()).interruptibleTurnId, id);
    await assert.rejects(stop(turnId), { code: 'turn_changed' });
    await stop(id);
    assert.equal((await read()).session.activity?.state, 'idle');
  },
);

test(
  'a pre-init failure settles the steer that became the root of the next run',
  { timeout: 10000 },
  async (t) => {
    const { steer, waitForFile, stop, registrations } = await setup(t, 'reject-next');
    const rejected = assert.rejects(steer('defer', randomUUID()), {
      code: 'native_rejected',
      status: 422,
      message: /Invalid input/,
    });
    await waitForFile('deferred');
    await stop();
    await rejected;
    await t.waitFor(() => assert.deepEqual(registrations(), []), { interval: 10 });
  },
);

test(
  'stdout EOF reaps a child that keeps running after closing its pipe',
  { timeout: 10000 },
  async (t) => {
    const { registrations, stop, read } = await setup(t, 'pipe');
    const pid = registrations()[0].pid;
    assert.ok(pid);
    await assert.rejects(stop(), { code: 'interrupt_failed' });
    await t.waitFor(
      async () => {
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        assert.equal((await read()).interruptibleTurnId, undefined);
      },
      { interval: 20, timeout: 5000 },
    );
  },
);

for (const mode of ['eof', 'hold']) {
  test(
    'pending steer and interrupt settle cleanly on ' + (mode === 'eof' ? 'EOF' : 'close'),
    { timeout: 10000 },
    async (t) => {
      const { adapter, steer, stop, waitForFile, registrations } = await setup(t, mode);
      const pending = assert.rejects(steer('defer', randomUUID()), { code: 'delivery_unknown' });
      await waitForFile('deferred');
      const control = assert.rejects(stop(), { code: 'interrupt_failed' });
      await waitForFile('control');
      if (mode === 'hold') await adapter.close!();
      await Promise.all([pending, control]);
      await t.waitFor(() => assert.deepEqual(registrations(), []), { interval: 10 });
    },
  );
}
