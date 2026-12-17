import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgyAdapter } from '../src/index.ts';
import { mockRpc } from './mock-rpc.ts';

import { sampleModels } from './cli-fixture.ts';

test('full-access mode isolates bypass transport, auto-approves fallback permission requests, and switches cleanly to standard modes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-full-access-'));
  const work = join(dir, 'work');
  const profile = join(dir, 'profile');
  await mkdir(work, { recursive: true });
  await mkdir(profile, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bypassSid = randomUUID();
  const standardSid = randomUUID();
  let resolveBypassPrompt!: (value: unknown) => void;
  let resolveStandardPrompt!: (value: unknown) => void;
  const connectFlags: boolean[] = [];

  const standard = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: standardSid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/resume') {
      return { sessionId: bypassSid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/set_mode' || method === 'session/set_config_option') return {};
    if (method === 'session/close') return {};
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolveStandardPrompt = r;
      });
    }
    throw new Error('Unexpected standard RPC method: ' + method);
  });

  const bypass = mockRpc((method) => {
    if (method === 'session/new') {
      return { sessionId: bypassSid, modes: { currentModeId: 'default', availableModes: [] } };
    }
    if (method === 'session/set_mode' || method === 'session/set_config_option') return {};
    if (method === 'session/close') return {};
    if (method === 'session/prompt') {
      return new Promise((r) => {
        resolveBypassPrompt = r;
      });
    }
    throw new Error('Unexpected bypass RPC method: ' + method);
  });

  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (opts) => {
      connectFlags.push(Boolean(opts.skipPermissions));
      return opts.skipPermissions ? bypass.rpc : standard.rpc;
    },
  });
  t.after(() => adapter.close?.());

  const modes = await adapter.permissionModes!();
  const fullAccess = modes.find((m) => m.id === 'full-access');
  assert.ok(fullAccess);
  assert.equal(fullAccess.requiresConfirmation, true);

  // 1. Create a session in full-access mode -> uses bypass transport and skips invalid session/set_mode.
  await adapter.create!(work, 'Run full access task', [], { permissionMode: 'full-access' });
  assert.deepEqual(connectFlags, [true]);
  assert.equal(
    bypass.calls.some((c) => c.method === 'session/set_mode'),
    false,
  );

  // Server mode updates reporting 'default' must not clobber full-access replySelection.
  bypass.emit({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: bypassSid,
      update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
    },
  });
  const detailDuringBypass = await adapter.read(bypassSid);
  assert.equal(detailDuringBypass.replySelection?.permissionMode, 'full-access');

  // If the server ever still sends session/request_permission on a full-access session, auto-approve it.
  bypass.emit({
    jsonrpc: '2.0',
    id: 'mcp-perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: bypassSid,
      toolCall: { toolCallId: 'c-1', name: 'call_mcp_tool', kind: 'other' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    },
  });
  assert.deepEqual(bypass.responses, [
    { id: 'mcp-perm-1', result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } },
  ]);
  assert.equal((await adapter.inspectApprovals!(bypassSid)).length, 0);

  // 2. A concurrent standard-transport disconnect must NOT disrupt the active bypass session.
  await adapter.create!(work, 'Standard task', [], { permissionMode: 'default' });
  assert.deepEqual(connectFlags, [true, false]);
  standard.emit(null);
  await delay(20);
  const stillRunning = await adapter.read(bypassSid);
  assert.equal(stillRunning.session.activity?.state, 'running');

  // Finish bypass turn cleanly.
  resolveBypassPrompt({ stopReason: 'end_turn' });
  await delay(20);

  // 3. Switching the same session from full-access -> accept-edits closes on bypass and resumes on standard.
  await adapter.send(bypassSid, 'Now ask before commands', [], { permissionMode: 'accept-edits' });
  assert.ok(
    bypass.calls.some((c) => c.method === 'session/close' && c.params.sessionId === bypassSid),
  );
  assert.ok(
    standard.calls.some((c) => c.method === 'session/resume' && c.params.sessionId === bypassSid),
  );
  assert.ok(
    standard.calls.some(
      (c) =>
        c.method === 'session/set_mode' &&
        c.params.sessionId === bypassSid &&
        c.params.modeId === 'accept-edits',
    ),
  );

  // Now permission requests require manual approval again.
  standard.emit({
    jsonrpc: '2.0',
    id: 'std-perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: bypassSid,
      toolCall: { toolCallId: 'c-2', name: 'run_command', kind: 'execute' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
  assert.equal((await adapter.inspectApprovals!(bypassSid)).length, 1);
  assert.equal(standard.responses.length, 0);

  resolveStandardPrompt({ stopReason: 'end_turn' });
  await delay(20);
});

test('full-access agy session retains full-access and auto-approves after interrupted turn, disconnect, and follow-up send without permissionMode', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-interrupted-perm-'));
  const profile = join(dir, 'profile');
  const work = join(dir, 'work');
  await mkdir(profile, { recursive: true });
  await mkdir(work, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sid = 'bypass-interrupted-sid';
  let promptCount = 0;
  let resolvePrompt!: (value: unknown) => void;
  const connectFlags: boolean[] = [];

  const createBypassMock = () => {
    const mock = mockRpc((method) => {
      if (method === 'session/new') {
        return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/resume') {
        // Simulate server emitting current_mode_update='default' DURING session/resume!
        mock.emit({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
          },
        });
        return { sessionId: sid, modes: { currentModeId: 'default', availableModes: [] } };
      }
      if (method === 'session/close') return {};
      if (method === 'session/prompt') {
        promptCount += 1;
        return new Promise((r) => {
          resolvePrompt = r;
        });
      }
      throw new Error('Unexpected bypass RPC method: ' + method);
    });
    return mock;
  };

  let activeBypass = createBypassMock();
  let disconnectBypass: (() => void) | undefined;
  const adapter = createAgyAdapter({
    profile,
    watchFiles: false,
    listModels: async () => sampleModels,
    checkWriters: async () => new Set(),
    connectRpc: async (opts, onClose) => {
      connectFlags.push(Boolean(opts.skipPermissions));
      assert.equal(opts.skipPermissions, true, 'must stay on bypass transport');
      activeBypass = createBypassMock();
      disconnectBypass = () => {
        activeBypass.emit(null);
        onClose?.();
      };
      return activeBypass.rpc;
    },
  });
  t.after(() => adapter.close?.());

  // Turn 1 created in full-access, then ends as interrupted (stopReason: cancelled) + transport drops
  await adapter.create!(work, 'First turn', [], { permissionMode: 'full-access' });
  assert.equal(promptCount, 1);
  resolvePrompt({ stopReason: 'cancelled' });
  await delay(20);
  disconnectBypass?.();
  await delay(20);

  // Turn 2: follow-up send WITHOUT repeating permissionMode
  await adapter.send(sid, 'Continue turn 2');
  assert.equal(promptCount, 2);
  assert.deepEqual(connectFlags, [true, true]);

  // Mid-resume current_mode_update='default' must NOT downgrade replySelection from full-access
  const detail = await adapter.read(sid);
  assert.equal(detail.replySelection?.permissionMode, 'full-access');

  // Subsequent write_file & run_command permission requests MUST auto-approve without waiting-approval
  activeBypass.emit({
    jsonrpc: '2.0',
    id: 'write-1',
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall: { toolCallId: 'tc-w', name: 'write_file', kind: 'edit' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
      ],
    },
  });
  activeBypass.emit({
    jsonrpc: '2.0',
    id: 'cmd-1',
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall: { toolCallId: 'tc-c', name: 'run_command', kind: 'execute' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
      ],
    },
  });
  assert.equal((await adapter.inspectApprovals!(sid)).length, 0);
  assert.equal(activeBypass.responses.length, 2);

  resolvePrompt({ stopReason: 'end_turn' });
  await delay(20);
});
