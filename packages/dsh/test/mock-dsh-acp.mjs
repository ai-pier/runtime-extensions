#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import readline from 'node:readline';

const dshHome = process.env.DSH_HOME || '';
const recordFile = process.env.MOCK_DSH_RECORD_FILE || '';
const recorded = {
  pid: process.pid,
  argv: process.argv.slice(2),
  dshHome,
  newSessions: [],
  resumedSessions: [],
  prompts: [],
  configMutations: [],
  cancelledSessions: [],
  closedSessions: [],
  permissionOutcomes: [],
};

function flushRecord() {
  if (!recordFile) return;
  mkdirSync(dirname(recordFile), { recursive: true });
  writeFileSync(recordFile, JSON.stringify(recorded, null, 2), 'utf8');
}

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

let nextServerReqId = 1000;
const pendingClientRequests = new Map();

function requestClient(method, params) {
  const id = nextServerReqId++;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

const sessions = new Map();

function makeConfigOptions(state) {
  const narrowReasoner =
    process.env.MOCK_DSH_NARROW_REASONER_EFFORTS === '1' &&
    state.modelValue === JSON.stringify(['deepseek-official', 'deepseek-reasoner']);
  const dynamicNarrow = Boolean(state.dynamicNarrow);
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: state.modelValue,
      options: [
        {
          group: 'deepseek-official',
          name: 'DeepSeek Official',
          options: [
            {
              value: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']),
              name: 'DeepSeek V4 Flash',
              description: 'Fast general model',
            },
            {
              value: JSON.stringify(['deepseek-official', 'deepseek-reasoner']),
              name: 'DeepSeek Reasoner',
              description: 'Deep reasoning model',
            },
          ],
        },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: state.effortValue,
      options:
        narrowReasoner || dynamicNarrow
          ? [
              { value: '', name: 'Provider default' },
              { value: 'low', name: 'Low' },
            ]
          : [
              { value: '', name: 'Provider default' },
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
    },
  ];
}

function validateMcpServers(mcpServers) {
  if (!Array.isArray(mcpServers)) return 'mcpServers must be an array';
  for (const [idx, server] of mcpServers.entries()) {
    if ('type' in server && server.type !== 'http') {
      return `mcpServers[${idx}] transport ${server.type} is not supported`;
    }
    if (!('type' in server)) {
      if (typeof server.command !== 'string' || !isAbsolute(server.command)) {
        return `mcpServers[${idx}].command must be an absolute path`;
      }
      if (!Array.isArray(server.env)) {
        return `mcpServers[${idx}].env must be an array of {name, value}`;
      }
    }
  }
  return undefined;
}

function readPersistedHeader(sessionId) {
  if (!dshHome) return undefined;
  const sqlitePath = join(dshHome, 'sessions', '.segments', 'sessions.sqlite');
  if (!existsSync(sqlitePath)) return undefined;
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const row = db.prepare('SELECT header FROM sessions WHERE session_id = ?').get(sessionId);
    if (!row || typeof row.header !== 'string') return undefined;
    return JSON.parse(row.header);
  } finally {
    db.close();
  }
}

async function handlePrompt(id, params) {
  const session = sessions.get(params.sessionId);
  if (!session) {
    respondError(id, -32602, `unknown session: ${params.sessionId}`);
    return;
  }
  if (session.inflight) {
    respondError(id, -32602, 'a prompt is already in flight for this session');
    return;
  }

  const text = (params.prompt || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');

  const controller = new AbortController();
  session.inflight = { id, controller };

  const emit = (update) => notify('session/update', { sessionId: session.id, update });

  try {
    if (text.includes('[APPROVE]')) {
      const callId = `call-approve-${randomUUID().slice(0, 6)}`;
      emit({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-pre-approve',
        content: { type: 'text', text: 'Need permission to run command.' },
      });
      emit({
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        title: 'bash',
        kind: 'other',
        status: 'in_progress',
        rawInput: { command: 'rm -rf tmp-demo' },
      });
      const decision = await requestClient('session/request_permission', {
        sessionId: session.id,
        toolCall: { toolCallId: callId },
        options: [
          ...(text.includes('[ALLOW_ALWAYS]')
            ? [{ optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' }]
            : []),
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      recorded.permissionOutcomes.push(decision);
      flushRecord();
      const allowed =
        decision?.outcome?.outcome === 'selected' && decision.outcome.optionId === 'allow-once';
      emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: allowed ? 'completed' : 'failed',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: allowed ? 'approved-output' : 'rejected-by-user' },
          },
        ],
      });
      emit({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-post-approve',
        content: {
          type: 'text',
          text: allowed ? 'Command ran after approval.' : 'Command was declined.',
        },
      });
      session.inflight = undefined;
      respond(id, { stopReason: 'end_turn' });
      return;
    }

    if (text.includes('[CRASH_ON_APPROVAL]')) {
      const callId = `call-crash-${randomUUID().slice(0, 6)}`;
      emit({
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        title: 'bash',
        kind: 'other',
        status: 'in_progress',
        rawInput: { command: 'echo crash' },
      });
      // Fire permission request without awaiting forever, then exit abruptly once sent.
      void requestClient('session/request_permission', {
        sessionId: session.id,
        toolCall: { toolCallId: callId },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      }).catch(() => {});
      setTimeout(() => {
        process.exit(1);
      }, 120);
      return;
    }

    if (text.includes('[EMIT_STDERR_CRASH]')) {
      process.stderr.write('SECRET_STDERR_MARKER_999 internal stack trace\n');
      setTimeout(() => {
        process.exit(2);
      }, 40);
      return;
    }

    if (text.includes('[IGNORE_CANCEL]')) {
      emit({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-hung',
        content: { type: 'text', text: 'Hung turn ignoring cancel...' },
      });
      await new Promise(() => {});
      return;
    }

    if (text.includes('[FAIL_PRE_WRITE]')) {
      session.inflight = undefined;
      respondError(id, -32000, 'Simulated upstream failure before turn/start persisted');
      return;
    }

    if (text.includes('[CANCEL_PRE_WRITE]')) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        controller.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      session.inflight = undefined;
      respond(id, { stopReason: controller.signal.aborted ? 'cancelled' : 'end_turn' });
      return;
    }

    if (text.includes('[TOOL_BEFORE_AFTER]')) {
      emit({
        sessionUpdate: 'agent_thought_chunk',
        messageId: 'msg-before-1',
        content: { type: 'text', text: 'Planning tool step.' },
      });
      emit({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg-before-1',
        content: { type: 'text', text: 'before' },
      });
      const callId = 'call-before-after-1';
      emit({
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        title: 'bash',
        kind: 'other',
        status: 'in_progress',
        rawInput: { command: 'echo mid-tool' },
      });
      try {
        await requestClient('session/request_permission', {
          sessionId: session.id,
          toolCall: {
            toolCallId: callId,
            title: 'bash',
            kind: 'other',
            rawInput: { command: 'echo mid-tool' },
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        });
      } catch {
        // Ignore disconnect during test teardown.
      }
      emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'mid-tool-ok' } }],
      });
      emit({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg-after-1',
        content: { type: 'text', text: 'after' },
      });
      await new Promise((resolve) => setTimeout(resolve, 140));
      session.inflight = undefined;
      respond(id, { stopReason: 'end_turn' });
      return;
    }

    if (text.includes('[DELAY]')) {
      emit({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-delay',
        content: { type: 'text', text: 'Slow step ' },
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      emit({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-delay',
        content: { type: 'text', text: 'complete.' },
      });
      session.inflight = undefined;
      respond(id, { stopReason: 'end_turn' });
      return;
    }

    if (text.includes('[SLOW]')) {
      emit({
        sessionUpdate: 'agent_thought_chunk',
        messageId: 'm-slow-thought',
        content: { type: 'text', text: 'Working slowly...' },
      });
      emit({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm-slow',
        content: { type: 'text', text: 'Streaming part 1...' },
      });
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        controller.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      session.inflight = undefined;
      if (controller.signal.aborted) {
        respond(id, { stopReason: 'cancelled' });
      } else {
        emit({
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-slow',
          content: { type: 'text', text: ' done.' },
        });
        respond(id, { stopReason: 'end_turn' });
      }
      return;
    }

    // Standard streaming response with thought + commentary + tool + final answer.
    emit({
      sessionUpdate: 'agent_thought_chunk',
      messageId: 'm-thought-1',
      content: { type: 'text', text: `Thinking on ${session.modelValue}/${session.effortValue}` },
    });
    emit({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-commentary-1',
      content: { type: 'text', text: 'Running diagnostic step.' },
    });
    const callId = `call-std-${randomUUID().slice(0, 6)}`;
    emit({
      sessionUpdate: 'tool_call',
      toolCallId: callId,
      title: 'read_file',
      kind: 'other',
      status: 'in_progress',
      rawInput: { path: 'README.md' },
    });
    emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: callId,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: '# Mock README' } }],
    });
    emit({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm-final-1',
      content: {
        type: 'text',
        text: `Reply(${session.modelValue}|${session.effortValue}): ${text}`,
      },
    });
    session.inflight = undefined;
    respond(id, { stopReason: 'end_turn' });
  } catch (error) {
    session.inflight = undefined;
    respondError(id, -32603, String(error));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to server-initiated request (session/request_permission).
  if (!msg.method && msg.id !== undefined) {
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) pending.reject(msg.error);
      else pending.resolve(msg.result);
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    respond(id, {
      protocolVersion: 1,
      agentInfo: { name: 'deepseek-harness-acp', version: '0.4.0-mock' },
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {}, list: {}, resume: {} },
      },
      authMethods: [],
    });
    return;
  }

  if (method === 'session/new') {
    const err = validateMcpServers(params.mcpServers ?? []);
    if (err) {
      respondError(id, -32602, err);
      return;
    }
    const sessionId =
      process.env.MOCK_DSH_BAD_SESSION_ID || `dsh-live-${randomUUID().slice(0, 12)}`;
    const isMainHome = dshHome && !dshHome.includes('pier-dsh-probe-');
    const state = {
      id: sessionId,
      cwd: params.cwd,
      modelValue: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']),
      effortValue: 'medium',
      dynamicNarrow: Boolean(isMainHome && process.env.MOCK_DSH_DYNAMIC_NARROW_MAIN === '1'),
      inflight: undefined,
    };
    sessions.set(sessionId, state);
    if (dshHome && process.env.MOCK_DSH_PERSIST_NEW === '1') {
      const segDir = join(dshHome, 'sessions', '.segments');
      mkdirSync(segDir, { recursive: true });
      writeFileSync(join(segDir, `${sessionId}.marker`), sessionId, 'utf8');
    }
    if (isMainHome && process.env.MOCK_DSH_PERSIST_EMPTY_SQLITE === '1') {
      const segDir = join(dshHome, 'sessions', '.segments');
      mkdirSync(segDir, { recursive: true });
      const sqlitePath = join(segDir, 'sessions.sqlite');
      const db = new DatabaseSync(sqlitePath);
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS segments (
            segment_id INTEGER PRIMARY KEY,
            segment_uuid TEXT NOT NULL UNIQUE,
            parent_id INTEGER REFERENCES segments(segment_id),
            base_seq INTEGER NOT NULL CHECK(base_seq >= 0)
          ) STRICT;
          CREATE TABLE IF NOT EXISTS segment_paths (
            segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
            member_id INTEGER NOT NULL REFERENCES segments(segment_id),
            end_seq INTEGER NOT NULL CHECK(end_seq >= 0),
            PRIMARY KEY(segment_id, member_id)
          ) STRICT, WITHOUT ROWID;
          CREATE TRIGGER IF NOT EXISTS segments_index_paths AFTER INSERT ON segments BEGIN
            INSERT INTO segment_paths VALUES (NEW.segment_id, NEW.segment_id, 9007199254740991);
            INSERT INTO segment_paths SELECT NEW.segment_id, NEW.parent_id, NEW.base_seq WHERE NEW.parent_id IS NOT NULL;
            INSERT INTO segment_paths SELECT NEW.segment_id, member_id, end_seq
              FROM segment_paths WHERE segment_id = NEW.parent_id AND member_id != NEW.parent_id;
          END;
          CREATE TABLE IF NOT EXISTS sessions (
            session_key INTEGER PRIMARY KEY,
            session_id TEXT NOT NULL UNIQUE,
            header TEXT NOT NULL,
            head_segment_id INTEGER NOT NULL UNIQUE REFERENCES segments(segment_id),
            inherited_count INTEGER NOT NULL CHECK(inherited_count >= 0),
            last_opened_at INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          CREATE TABLE IF NOT EXISTS events (
            event_no INTEGER PRIMARY KEY,
            segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
            seq INTEGER NOT NULL CHECK(seq >= 0),
            type TEXT NOT NULL,
            time INTEGER NOT NULL,
            surface_op TEXT,
            source_seqs TEXT,
            ignorable INTEGER CHECK(ignorable IS NULL OR ignorable = 1),
            codec INTEGER NOT NULL CHECK(codec >= 0),
            data ANY NOT NULL,
            UNIQUE(segment_id, seq)
          ) STRICT;
        `);
        const nextSeg =
          (db.prepare('SELECT COALESCE(MAX(segment_id), 0) AS m FROM segments').get()?.m ?? 0) + 1;
        db.prepare(
          'INSERT INTO segments (segment_id, segment_uuid, parent_id, base_seq) VALUES (?, ?, NULL, 0)',
        ).run(nextSeg, randomUUID());
        db.prepare(
          'INSERT INTO sessions (session_id, header, head_segment_id, inherited_count) VALUES (?, ?, ?, 0)',
        ).run(
          sessionId,
          JSON.stringify({ version: 4, id: sessionId, createdAt: Date.now(), cwd: params.cwd }),
          nextSeg,
        );
      } finally {
        db.close();
      }
    }
    recorded.newSessions.push({ sessionId, cwd: params.cwd, mcpServers: params.mcpServers ?? [] });
    flushRecord();
    respond(id, { sessionId, configOptions: makeConfigOptions(state) });
    return;
  }

  if (method === 'mock/hang') {
    // Deliberately never respond so client RPC timeout cleanup can be verified.
    return;
  }

  if (method === 'session/resume') {
    const err = validateMcpServers(params.mcpServers ?? []);
    if (err) {
      respondError(id, -32602, err);
      return;
    }
    if (sessions.has(params.sessionId)) {
      respondError(id, -32602, `session is already active: ${params.sessionId}`);
      return;
    }
    const persisted = readPersistedHeader(params.sessionId);
    if (persisted && persisted.cwd && persisted.cwd !== params.cwd) {
      respondError(id, -32602, `session cwd does not match: ${params.cwd}`);
      return;
    }
    const state = {
      id: params.sessionId,
      cwd: params.cwd,
      modelValue: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']),
      effortValue: 'medium',
      inflight: undefined,
    };
    sessions.set(params.sessionId, state);
    recorded.resumedSessions.push({
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    });
    flushRecord();
    // Upstream @deepseek-ai/dsh-acp deliberately does NOT replay history on session/resume.
    respond(id, { configOptions: makeConfigOptions(state) });
    return;
  }

  if (method === 'session/set_config_option') {
    const state = sessions.get(params.sessionId);
    if (!state) {
      respondError(id, -32602, `unknown session: ${params.sessionId}`);
      return;
    }
    if (params.configId === 'model') {
      state.modelValue = params.value;
      if (
        process.env.MOCK_DSH_NARROW_REASONER_EFFORTS === '1' &&
        params.value === JSON.stringify(['deepseek-official', 'deepseek-reasoner']) &&
        state.effortValue === 'high'
      ) {
        // Simulate upstream automatically downgrading unsupported effort when switching model.
        state.effortValue = 'low';
      }
    } else if (params.configId === 'reasoning_effort') {
      state.effortValue = params.value;
    } else {
      respondError(id, -32602, `unknown session config option: ${params.configId}`);
      return;
    }
    recorded.configMutations.push({
      sessionId: state.id,
      configId: params.configId,
      value: params.value,
      duringPrompt: Boolean(state.inflight),
    });
    flushRecord();
    const configOptions = makeConfigOptions(state);
    notify('session/update', {
      sessionId: state.id,
      update: { sessionUpdate: 'config_option_update', configOptions },
    });
    respond(id, { configOptions });
    return;
  }

  if (method === 'session/prompt') {
    recorded.prompts.push({ sessionId: params.sessionId });
    flushRecord();
    void handlePrompt(id, params);
    return;
  }

  if (method === 'session/cancel') {
    const state = sessions.get(params.sessionId);
    recorded.cancelledSessions.push(params.sessionId);
    flushRecord();
    if (state?.inflight) {
      state.inflight.controller.abort();
    }
    return;
  }

  if (method === 'session/close') {
    const state = sessions.get(params.sessionId);
    if (!state) {
      respondError(id, -32602, `unknown session: ${params.sessionId}`);
      return;
    }
    if (state.inflight) state.inflight.controller.abort();
    sessions.delete(params.sessionId);
    recorded.closedSessions.push(params.sessionId);
    flushRecord();
    respond(id, {});
    return;
  }

  if (id !== undefined) {
    respondError(id, -32601, `method not found: ${method}`);
  }
});

rl.on('close', () => {
  flushRecord();
  process.exit(0);
});
