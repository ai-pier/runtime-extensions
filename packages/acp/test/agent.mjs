#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const { env } = process;
const root = env.XDG_DATA_HOME;
mkdirSync(root, { recursive: true });
const trace = join(root, 'trace.jsonl');
const file = join(root, 'native.json');
const sessionId = env.MOCK_ID ?? 'session-1';
const capabilities = JSON.parse(env.MOCK_CAPS ?? '{}');
const settings = JSON.parse(env.MOCK_SETTINGS ?? '{}');
const secondSettings = env.MOCK_SECOND_SETTINGS ? JSON.parse(env.MOCK_SECOND_SETTINGS) : undefined;
const nullAgentInfo = env.MOCK_NULL_AGENT_INFO === '1';
const repeatCursor = env.MOCK_REPEAT_CURSOR === '1';
const resumeMeta = env.MOCK_RESUME_META === '1';
const loadError = env.MOCK_LOAD_ERROR ? JSON.parse(env.MOCK_LOAD_ERROR) : undefined;
const loadErrorsById = env.MOCK_LOAD_ERRORS ? JSON.parse(env.MOCK_LOAD_ERRORS) : undefined;
let createdCount = 0;
function readStore() {
  if (!existsSync(file)) return { sessions: {} };
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  return parsed.sessions ? parsed : { sessions: { [sessionId]: parsed } };
}
let store = readStore();
let sessionsById = store.sessions;
function reloadStore() {
  store = readStore();
  sessionsById = store.sessions;
}
function saveStore() {
  writeFileSync(file, JSON.stringify({ sessions: sessionsById }));
}
function getSession(id = sessionId) {
  return (sessionsById[id] ??= { updates: [] });
}
writeFileSync(
  join(root, 'launch.json'),
  JSON.stringify({
    args: process.argv.slice(2),
    gemini: env.GEMINI_CLI_HOME,
    opencode: env.OPENCODE_CONFIG_DIR,
    profile: env.PIER_ACP_PROFILE,
    config: env.XDG_CONFIG_HOME,
    cache: env.XDG_CACHE_HOME,
    state: env.XDG_STATE_HOME,
  }),
);

function send(frame) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
}
function replay(update, targetId = sessionId) {
  send({ method: 'session/update', params: { sessionId: targetId, update } });
}
function emit(update, targetId = sessionId) {
  getSession(targetId).updates.push(update);
  replay(update, targetId);
}
function chunk(text, sessionUpdate = 'agent_message_chunk', targetId = sessionId) {
  emit({ sessionUpdate, content: { type: 'text', text } }, targetId);
}

let prompt;
let activeSessionId = sessionId;
let cancelled;
let pages = 0;
const pending = new Set();
function finish() {
  saveStore();
  send({ id: prompt, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
}
function permission(id, duration, extraToolCall = {}) {
  pending.add(id);
  send({
    id,
    method: 'session/request_permission',
    params: {
      sessionId: activeSessionId,
      toolCall: { toolCallId: id, kind: 'execute', title: 'pwd', ...extraToolCall },
      options:
        id === 'first'
          ? [
              { kind: 'allow_always', optionId: 'always-allow', name: 'Allow always' },
              { kind: 'reject_always', optionId: 'deny', name: "Don't allow" },
            ]
          : ['allow', 'reject'].map((action, index) => ({
              kind: action + '_' + duration,
              optionId: id + '-' + index,
              name: action,
            })),
    },
  });
}

for await (const line of createInterface({ input: process.stdin })) {
  const frameObj = JSON.parse(line);
  const { id, method, params, jsonrpc } = frameObj;
  if (jsonrpc !== '2.0') throw Error('Expected JSON-RPC 2.0');
  appendFileSync(trace, JSON.stringify({ ...frameObj, pid: process.pid }) + '\n');
  const reply = (result) => send({ id, result });
  if (!method && pending.delete(id)) {
    if (pending.size === 0) finish();
  } else if (method === 'initialize') {
    reply({
      protocolVersion: 1,
      agentCapabilities: capabilities,
      agentInfo: nullAgentInfo ? null : { name: 'mock', version: '1' },
    });
  } else if (method === 'session/new') {
    reloadStore();
    createdCount += 1;
    let nextId = !sessionsById[sessionId]?.cwd
      ? sessionId
      : `${sessionId}-${Object.keys(sessionsById).length + 1}`;
    while (sessionsById[nextId]?.cwd) nextId = `${sessionId}-${++createdCount}-${process.pid}`;
    const target = getSession(nextId);
    target.cwd = params.cwd;
    saveStore();
    const isSecond = Object.keys(sessionsById).filter((k) => sessionsById[k]?.cwd).length > 1;
    const nextSettings = isSecond && secondSettings ? secondSettings : settings;
    reply({ sessionId: nextId, ...nextSettings });
  } else if (method === 'session/list') {
    reloadStore();
    if (!params?.cursor) pages = 0;
    if (++pages > 2) throw Error('Repeated session/list cursor');
    const sessions = Object.entries(sessionsById)
      .filter(([, entry]) => entry.cwd)
      .map(([sid, entry]) => ({
        sessionId: sid,
        cwd: entry.cwd,
        title: entry.title ?? 'Saved',
        ...(entry.updatedAt && { updatedAt: entry.updatedAt }),
        ...(entry.additionalDirectories && { additionalDirectories: entry.additionalDirectories }),
      }));
    const nextCursor = repeatCursor ? 'same' : pages === 1 ? 'page-2' : undefined;
    reply(nextCursor ? { sessions, nextCursor } : { sessions });
  } else {
    if (method !== 'session/cancel') reloadStore();
    if (!sessionsById[params?.sessionId]?.cwd) {
      send({ id, error: { code: -32002, message: 'Session not found' } });
    } else if (method === 'session/load' || method === 'session/resume') {
      const targetId = params.sessionId;
      const scopedError = loadErrorsById?.[targetId] ?? loadError;
      if (scopedError) {
        send({ id, error: scopedError });
        continue;
      }
      const snapshotTarget = {
        ...sessionsById[targetId],
        updates: [...sessionsById[targetId].updates],
      };
      const replyLoad = () => {
        const target = snapshotTarget;
        if (method === 'session/load') {
          if (env.MOCK_LOAD_SESSION_INFO === '1' || target.emitSessionInfoOnLoad) {
            replay(
              {
                sessionUpdate: 'session_info_update',
                ...(target.title && { title: target.title }),
                ...(target.updatedAt && { updatedAt: target.updatedAt }),
              },
              targetId,
            );
          }
          target.updates.forEach((u) => replay(u, targetId));
        } else if (resumeMeta) {
          replay(
            { sessionUpdate: 'available_commands_update', availableCommands: [{ name: '/help' }] },
            targetId,
          );
        }
        reply(targetId === sessionId ? settings : (secondSettings ?? settings));
      };
      const loadDelayMs = method === 'session/load' ? Number(env.MOCK_LOAD_DELAY_MS ?? 0) : 0;
      if (loadDelayMs > 0) setTimeout(replyLoad, loadDelayMs);
      else replyLoad();
    } else if (method === 'session/prompt') {
      prompt = id;
      activeSessionId = params.sessionId;
      cancelled = false;
      const target = getSession(activeSessionId);
      const text = params.prompt[0].text;
      if (text === 'reject-prompt') {
        prompt = null;
        send({ id, error: { code: -32602, message: 'Invalid prompt parameters' } });
      } else {
        for (const content of params.prompt)
          target.updates.push({ sessionUpdate: 'user_message_chunk', content });
        if (text === 'approve') {
          permission('first', 'always');
          permission('second', 'once', { name: null, title: null, kind: null, locations: null });
        } else if (text === 'approve-tri-state') {
          pending.add('tri');
          send({
            id: 'tri',
            method: 'session/request_permission',
            params: {
              sessionId: activeSessionId,
              toolCall: { toolCallId: 'tri', kind: 'execute', title: 'echo tri' },
              options: [
                { kind: 'allow_once', optionId: 'tri-once', name: 'Allow once' },
                { kind: 'allow_always', optionId: 'tri-always', name: 'Allow always' },
                { kind: 'reject_once', optionId: 'tri-deny', name: 'Deny' },
              ],
            },
          });
        } else if (text === 'approve-once-only') {
          permission('once-only', 'once');
        } else if (text === 'approve-always-config-only') {
          pending.add('always-cfg');
          send({
            id: 'always-cfg',
            method: 'session/request_permission',
            params: {
              sessionId: activeSessionId,
              toolCall: { toolCallId: 'always-cfg', kind: 'execute', title: 'echo cfg' },
              options: [
                { kind: 'allow_always_config', optionId: 'cfg-always', name: 'Always allow' },
                { kind: 'reject_once', optionId: 'cfg-deny', name: 'Deny' },
              ],
            },
          });
        } else if (text === 'progress-hold') {
          emit(
            {
              sessionUpdate: 'plan',
              entries: [{ content: 'Build', status: 'in_progress', priority: 'high' }],
            },
            activeSessionId,
          );
          emit(
            {
              sessionUpdate: 'tool_call',
              toolCallId: 'phase',
              title: 'update_focus',
              status: 'in_progress',
              rawInput: { focus: 'Building assets' },
            },
            activeSessionId,
          );
          emit(
            { sessionUpdate: 'tool_call_update', toolCallId: 'phase', status: 'completed' },
            activeSessionId,
          );
        } else if (text === 'silent') {
          // Wait silently until session/cancel arrives without emitting any output first.
        } else if (text === 'stream-hold') {
          chunk('partial ', 'agent_message_chunk', activeSessionId);
          chunk('answer', 'agent_message_chunk', activeSessionId);
        } else if (text === 'meta-interleaved') {
          chunk('hel', 'agent_message_chunk', activeSessionId);
          replay(
            { sessionUpdate: 'available_commands_update', availableCommands: [] },
            activeSessionId,
          );
          chunk('lo', 'agent_message_chunk', activeSessionId);
          finish();
        } else if (text === 'switch-mode') {
          emit({ sessionUpdate: 'current_mode_update', currentModeId: 'ask' }, activeSessionId);
          chunk('switched', 'agent_message_chunk', activeSessionId);
          finish();
        } else if (text === 'interrupt') {
          emit(
            {
              sessionUpdate: 'tool_call',
              toolCallId: 'run',
              kind: 'execute',
              title: 'pwd',
              status: 'in_progress',
            },
            activeSessionId,
          );
          permission('before', 'once');
          permission('also-before', 'once');
        } else {
          if (text === 'tools') {
            chunk('think', 'agent_thought_chunk', activeSessionId);
            chunk('ing', 'agent_thought_chunk', activeSessionId);
            emit(
              {
                sessionUpdate: 'tool_call',
                toolCallId: 'read',
                title: 'Read',
                kind: 'read',
                locations: [{ path: '/a' }],
                status: 'in_progress',
              },
              activeSessionId,
            );
            emit(
              {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'read',
                status: 'completed',
                content: [{ type: 'content', content: { type: 'text', text: 'old' } }],
              },
              activeSessionId,
            );
            emit(
              {
                sessionUpdate: 'tool_call',
                toolCallId: 'edit',
                title: 'Edit',
                kind: 'edit',
                status: 'completed',
                content: [
                  { type: 'diff', path: '/a', oldText: 'old', newText: 'new' },
                  { type: 'diff', path: '/b', oldText: null, newText: 'created' },
                ],
              },
              activeSessionId,
            );
            emit(
              {
                sessionUpdate: 'config_option_update',
                configOptions: [
                  {
                    id: 'policy',
                    category: 'mode',
                    type: 'select',
                    currentValue: 'ask',
                    options: [{ value: 'ask', name: 'Ask' }],
                  },
                ],
              },
              activeSessionId,
            );
          }
          chunk('reply: ', 'agent_message_chunk', activeSessionId);
          chunk(text, 'agent_message_chunk', activeSessionId);
          finish();
        }
      }
    } else if (method === 'session/cancel') {
      cancelled = true;
      const lastUser = getSession(activeSessionId)
        .updates.filter((u) => u.sessionUpdate === 'user_message_chunk')
        .at(-1)?.content?.text;
      if (['silent', 'stream-hold', 'progress-hold'].includes(lastUser)) {
        finish();
        continue;
      }
      chunk('last packet', 'agent_message_chunk', activeSessionId);
      emit(
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'run',
          status: 'completed',
          rawOutput: 'done',
        },
        activeSessionId,
      );
      // Do not finish until the client has answered both old and late requests.
      permission('late', 'once');
    } else if (
      [
        'session/set_mode',
        'session/set_model',
        'session/set_config_option',
        'session/close',
      ].includes(method)
    ) {
      const delayMs =
        (method === 'session/set_mode' || method === 'session/set_config_option') &&
        Number(env.MOCK_SET_MODE_DELAY_MS) > 0
          ? Number(env.MOCK_SET_MODE_DELAY_MS)
          : 0;
      if (delayMs > 0) setTimeout(() => reply({}), delayMs);
      else reply({});
    } else {
      send({ id, error: { code: -32601, message: 'Unknown method' } });
    }
  }
}
