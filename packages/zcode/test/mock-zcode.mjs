#!/usr/bin/env node
// Synthetic public ZCode Protocol v1 / V4 wire-3 peer. No provider or real CLI is invoked.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import split from 'split2';

if (process.argv.includes('--version')) {
  console.log('3.14.3');
  process.exit(0);
}
if (process.argv.includes('--help')) {
  console.log('ZCode CLI\nUsage: zcode [options]\nCommands: app-server agent-server');
  process.exit(0);
}
if (process.argv[2] === 'doctor' && process.argv.includes('--json')) {
  console.log(
    JSON.stringify({
      cli: { name: 'zcode', processName: 'zcode-cli', version: '3.14.3' },
      runtime: { sea: false, platform: process.platform, node: process.version },
      packaging: { default: 'node-bundle', sea: 'optional' },
    }),
  );
  process.exit(0);
}
if (process.argv[2] !== 'app-server') process.exit(9);
const configPath = join(process.cwd(), 'mock-config.json');
const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
const sessions = new Map();
const subscriptions = new Map();
const timers = new Set();
let serial = 0;
let ordinal = 0;
function write(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}
function respond(id, result) {
  write({ id, result });
}
function schedule(operation, delay = 80) {
  const timer = setTimeout(() => {
    timers.delete(timer);
    operation();
  }, delay);
  timers.add(timer);
}
function state(nativeId) {
  let current = sessions.get(nativeId);
  if (!current) {
    current = {
      protocolVersion: 1,
      sessionId: nativeId,
      logEpoch: `epoch-${nativeId}`,
      seq: 0,
      revision: 0,
      control: {
        phase: 'completedSuccess',
        canStop: false,
        activeWorks: [],
      },
      pendingInteractions: [],
      rows: { window: [], totalCount: 0, firstRowId: null },
    };
    sessions.set(nativeId, current);
  }
  return current;
}
function emit(nativeId) {
  const sub = subscriptions.get(nativeId);
  if (!sub) return;
  const current = state(nativeId);
  const frame = {
    topic: `conversation/${nativeId}`,
    subscriptionId: sub.subscriptionId,
    fromSeq: 0,
    toSeq: current.seq,
    sentAt: Date.now(),
    payload: { kind: 'snapshot', snapshot: current },
  };
  const base = {
    wireVersion: 3,
    deliveryKind: sub.initial ? 'initial' : 'online',
    logicalFrameId: `frame-${++ordinal}`,
    logicalFrameOrdinal: ordinal,
    topic: frame.topic,
    subscriptionId: frame.subscriptionId,
  };
  sub.initial = false;
  if (config.fragments) {
    const bytes = Buffer.from(JSON.stringify(frame));
    const half = Math.ceil(bytes.length / 2);
    const checksum = { algorithm: 'crc32', value: crc32(bytes).toString(16).padStart(8, '0') };
    for (let index = 0; index < 2; index++)
      write({
        method: 'v4/conversation/frame',
        params: {
          ...base,
          kind: 'fragment',
          fragmentIndex: index,
          fragmentCount: 2,
          logicalBytes: bytes.length,
          checksum,
          dataBase64: bytes.subarray(index * half, (index + 1) * half).toString('base64'),
        },
      });
  } else {
    write({ method: 'v4/conversation/frame', params: { ...base, kind: 'complete', frame } });
  }
}
function complete(nativeId, row, status = 'completedSuccess') {
  const current = state(nativeId);
  row.state = status;
  row.endedAt = Date.now();
  const assistant = current.rows.window.findLast((item) => item.kind === 'assistantText');
  if (assistant) {
    assistant.state =
      status === 'failed'
        ? 'failed'
        : status === 'completedInterrupted'
          ? 'interrupted'
          : 'complete';
    assistant.text = status === 'completedSuccess' ? 'Native final answer \u2028 intact' : '';
  }
  current.control = {
    phase: status === 'failed' ? 'error' : status,
    canStop: false,
    activeWorks: [],
  };
  if (config.followingWork && !row.followingWorkAdded) {
    row.followingWorkAdded = true;
    const turnId = `following-turn-${++serial}`;
    current.rows.window.push({
      rowId: current.rows.window.length,
      kind: 'turnHeader',
      turnId,
      sourceCommandId: 'different-following-command',
      state: 'running',
      startedAt: Date.now(),
    });
    current.control = {
      phase: 'running',
      canStop: true,
      activeWorks: [
        {
          kind: 'primaryTurn',
          foregroundExecutionId: `execution-${turnId}`,
          startedAt: Date.now(),
        },
      ],
    };
  }
  current.seq++;
  current.revision++;
  emit(nativeId);
}
function start(nativeId, sourceCommandId, text) {
  const current = state(nativeId);
  const turnId = `turn-${++serial}`;
  const row = {
    rowId: current.rows.window.length,
    kind: 'turnHeader',
    entityId: turnId,
    turnId,
    sourceCommandId,
    state: 'running',
    startedAt: Date.now(),
  };
  current.rows.window.push(
    row,
    {
      rowId: row.rowId + 1,
      kind: 'userInput',
      turnId,
      entityId: `input-${serial}`,
      sourceCommandId,
      text,
    },
    {
      rowId: row.rowId + 2,
      kind: 'assistantText',
      turnId,
      entityId: `assistant-${serial}`,
      state: 'streaming',
      text: '',
    },
  );
  current.rows.totalCount = current.rows.window.length;
  current.rows.firstRowId = current.rows.window[0].rowId;
  current.control = {
    phase: 'running',
    canStop: true,
    activeWorks: [
      { kind: 'primaryTurn', foregroundExecutionId: `execution-${turnId}`, startedAt: Date.now() },
    ],
  };
  current.seq++;
  current.revision++;
  if (text.startsWith('interaction:')) {
    const kind = text.endsWith('question') ? 'userInput' : 'permission';
    current.pendingInteractions = [
      {
        interactionId: `interaction-${turnId}`,
        kind,
        anchorRowId: row.rowId,
        createdAt: Date.now(),
        payload:
          kind === 'permission'
            ? {
                kind,
                toolCallId: `call-${turnId}`,
                toolName: 'read',
                summary: 'Read source file',
                detail: { path: 'example.ts' },
                options: [
                  { optionId: 'allow', label: 'Allow once', kind: 'allowOnce' },
                  { optionId: 'deny', label: 'Decline', kind: 'deny' },
                ],
              }
            : {
                kind,
                prompt: 'Choose an answer',
                freeText: true,
                options: [{ optionId: 'yes', label: 'Yes' }],
                ...(text === 'interaction:multi-question' && {
                  toolName: 'AskUserQuestion',
                  questions: [
                    {
                      question: 'Which library should we use?',
                      header: 'Library',
                      options: [
                        { value: 'public-library', label: 'Public library' },
                        { value: 'other-library', label: 'Other library' },
                      ],
                    },
                    {
                      question: 'Which features should be enabled?',
                      header: 'Features',
                      multiSelect: true,
                      options: [
                        { value: 'read', label: 'Read' },
                        { value: 'write', label: 'Write' },
                      ],
                    },
                  ],
                }),
              },
      },
    ];
  }
  emit(nativeId);
  if (text !== 'hold' && !text.startsWith('interaction:'))
    schedule(() => complete(nativeId, row, text === 'fail' ? 'failed' : 'completedSuccess'));
  return { turnId, row };
}
const input = split();
input.on('data', (line) => {
  const request = JSON.parse(line);
  appendFileSync(join(process.cwd(), 'requests.ndjson'), JSON.stringify(request) + '\n');
  if ('jsonrpc' in request) process.exit(11);
  if (request.method === 'runtime/capabilities') {
    if (config.crashHandshake) return process.exit(42);
    if (config.malformed) return process.stdout.write('not-json\n');
    if (config.unknownResponse) return respond('unknown', {});
    return respond(request.id, { independentPlanState: true });
  }
  if (request.method === 'v4/conversation/subscribe') {
    if (!request.params.connectionId || request.params.clientMode !== 'web-remote-replayable')
      return write({
        id: request.id,
        error: { code: -32602, message: 'Missing subscribe connection identity' },
      });
    const nativeId = request.params.topic.slice('conversation/'.length);
    state(nativeId);
    const subscriptionId = `subscription-${++serial}`;
    subscriptions.set(nativeId, { subscriptionId, initial: true });
    respond(request.id, {
      ack: { subscriptionId, mode: 'snapshot', logEpoch: `epoch-${nativeId}` },
    });
    emit(nativeId);
    return;
  }
  if (request.method !== 'v4/command') {
    write({ id: request.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  const command = request.params;
  const ack = (result, status = 'accepted') =>
    respond(request.id, {
      commandId: command.commandId,
      status,
      revisionAtDecision: command.sessionId ? state(command.sessionId).revision : 0,
      ...(result && { result }),
    });
  if (command.type === 'createSession') {
    if (command.payload.config?.mode !== 'build') process.exit(12);
    const nativeId = `session-${++serial}`;
    start(nativeId, command.commandId, command.payload.firstInput.text);
    ack({ type: 'createSession', sessionId: nativeId });
    return;
  }
  if (command.type === 'sendText') {
    if (command.payload.text === 'crash') process.exit(42);
    if (command.payload.text === 'reject') return ack(undefined, 'rejected');
    ack({ type: 'inputAccepted', inputId: `input-${serial}` });
    if (command.payload.text === 'guide') {
      const current = state(command.sessionId);
      const row = current.rows.window.findLast(
        (item) => item.kind === 'turnHeader' && item.state === 'running',
      );
      if (!row) throw new Error('Mock guide requires the original running native turn');
      current.rows.window.push({
        rowId: current.rows.window.length,
        kind: 'userInput',
        turnId: row.turnId,
        sourceCommandId: config.wrongGuideSource ? 'wrong-command' : command.commandId,
        text: 'native guide',
      });
      current.seq++;
      current.revision++;
      emit(command.sessionId);
      if (!config.wrongGuideSource) schedule(() => complete(command.sessionId, row));
      return;
    }
    start(command.sessionId, command.commandId, command.payload.text);
    return;
  }
  if (command.type === 'stop') {
    const current = state(command.sessionId);
    const expected = current.control.activeWorks[0]?.foregroundExecutionId;
    if (command.payload.expectedForegroundExecutionId !== expected) return ack(undefined, 'stale');
    ack();
    const row = current.rows.window.findLast((item) => item.kind === 'turnHeader');
    schedule(() => complete(command.sessionId, row, 'completedInterrupted'), 10);
    return;
  }
  if (command.type === 'resolveInteraction') {
    const current = state(command.sessionId);
    const pending = current.pendingInteractions.find(
      (item) => item.interactionId === command.payload.interactionId,
    );
    if (!pending) return ack(undefined, 'noop');
    if (pending.kind === 'userInput' && command.payload.answer.action === 'accept') {
      const content = command.payload.answer.content;
      if (pending.payload.questions) {
        const expectedKeys = pending.payload.questions.map((question) => question.question);
        if (
          !content?.answers ||
          expectedKeys.some((key) => !(key in content.answers)) ||
          Object.keys(content.answers).some((key) => !expectedKeys.includes(key))
        )
          throw new Error(
            'Mock native AskUserQuestion expects answers keyed by question text, not headers',
          );
      } else if (content?.answer === undefined) {
        throw new Error('Mock native single-question response expects content.answer');
      }
    }
    ack({ type: 'resolveInteraction', resolvedBy: { clientId: command.clientId } });
    current.pendingInteractions = [];
    const row = current.rows.window.findLast((item) => item.kind === 'turnHeader');
    complete(
      command.sessionId,
      row,
      command.payload.answer.action === 'decline' ? 'failed' : 'completedSuccess',
    );
    return;
  }
  if (command.type === 'forkAssistant') {
    const parent = state(command.sessionId);
    if (command.baseRevision !== parent.revision || command.baseLogEpoch !== parent.logEpoch)
      return ack(undefined, 'stale');
    const target = parent.rows.window.find((item) => item.rowId === command.payload.target.rowId);
    if (!target || target.entityId !== command.payload.target.entityId)
      return ack(undefined, 'stale');
    const childId = `fork-${++serial}`;
    const child = state(childId);
    child.rows.window = [
      {
        rowId: 0,
        kind: 'timelineMarker',
        turnId: 'fork-boundary',
        [config.legacyForkPayload ? 'payload' : 'marker']: {
          type: 'forkNotice',
          parentSessionId: config.forkParentMismatch ? 'different-parent' : command.sessionId,
          parentRowId: 0,
        },
      },
    ];
    child.rows.totalCount = 1;
    child.rows.firstRowId = 0;
    ack({ type: 'forkAssistant', sessionId: childId });
    return;
  }
  ack(undefined, 'rejected');
});
process.stdin.pipe(input);
process.on('SIGTERM', () => {
  for (const timer of timers) clearTimeout(timer);
  process.exit(0);
});
