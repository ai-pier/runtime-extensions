import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const commandSchema = z.array(z.record(z.string(), z.unknown()));

/** A real stdio process with Pi's native type/response/event protocol and disk format. */
export async function mockPi(config: { sessionId?: string; cancelClone?: boolean } = {}) {
  const parent = join(process.cwd(), '.verification');
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'pi-adapter-'));
  const packageDir = join(dir, 'installed pi with spaces');
  const agentDir = join(dir, 'agent');
  const sessionDir = join(agentDir, 'sessions');
  const stateDir = join(dir, 'state');
  const cwd = join(dir, 'workspace with spaces');
  const executable = join(packageDir, 'dist', 'bundle', 'cli.js');
  const commandLog = join(dir, 'commands.json');
  const configFile = join(dir, 'mock-config.json');
  await Promise.all([
    mkdir(join(packageDir, 'dist', 'bundle'), { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(cwd, { recursive: true }),
  ]);
  await writeFile(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: '@earendil-works/pi-coding-agent',
      version: '1.10.0',
      type: 'module',
      bin: { pi: 'dist/bundle/cli.js' },
    }),
  );
  await writeFile(commandLog, '[]');
  await writeFile(configFile, JSON.stringify(config));
  await writeFile(
    executable,
    script
      .replace('__COMMAND_LOG__', JSON.stringify(commandLog))
      .replace('__MOCK_CONFIG__', JSON.stringify(configFile)),
  );
  await chmod(executable, 0o755);
  return {
    dir,
    agentDir,
    sessionDir,
    stateDir,
    cwd,
    executable,
    commandLog,
    options: {
      agentDir,
      sessionDir,
      stateDir,
      executable,
      watchFiles: false,
      turnTimeoutMs: 10000,
    },
    async commands() {
      return commandSchema.parse(JSON.parse(await readFile(commandLog, 'utf8')));
    },
    async close() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const script = String.raw`#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import split from 'split2';

if (process.argv.includes('--version')) {
  process.stdout.write('1.10.0\n');
  process.exit(0);
}
const logFile = __COMMAND_LOG__;
const fixtureConfig = JSON.parse(readFileSync(__MOCK_CONFIG__, 'utf8'));
function log(record) {
  const records = JSON.parse(readFileSync(logFile, 'utf8'));
  records.push(record);
  const nextLog = logFile + '.' + process.pid + '.' + randomUUID();
  writeFileSync(nextLog, JSON.stringify(records), { flag: 'wx' });
  renameSync(nextLog, logFile);
}
const args = process.argv.slice(2);
const option = (key) => args[args.indexOf(key) + 1];
if (option('--mode') !== 'rpc' || args.includes('--approve')) process.exit(4);
const root = option('--session-dir');
const ephemeral = args.includes('--no-session');
log({ type: 'launch', args, cwd: process.cwd(), pid: process.pid });
let header;
let entries = [];
let file;
let run;
let timeout;
let entryCount = 0;
let model = { id: 'mock-model', provider: 'example', name: 'Mock Model', reasoning: true,
  input: ['text', 'image'], api: 'openai-responses', contextWindow: 128000, maxTokens: 8192 };
let thinkingLevel = 'medium';
const ids = new Set();
const write = (record) => process.stdout.write(JSON.stringify(record) + '\n');
function state() {
  return { sessionId: header.id, sessionFile: ephemeral ? undefined : file,
    model, thinkingLevel, isStreaming: Boolean(run), isCompacting: false,
    pendingMessageCount: 0, messageCount: entries.filter((entry) => entry.type === 'message').length };
}
function newSession(parentSession) {
  const id = fixtureConfig.sessionId ? fixtureConfig.sessionId + '-' + randomUUID() : randomUUID();
  header = { type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: process.cwd(),
    ...(parentSession ? { parentSession } : {}) };
  file = join(root, '--encoded-directory-do-not-decode--', id + '.jsonl');
  entries = []; entryCount = 0;
}
function persistNewSession() {
  if (ephemeral) return;
  mkdirSync(dirname(file), { recursive: true });
  // Pi defers the first file until an assistant exists, then creates it exclusively.
  // Ordinary messages must never truncate or replace an existing native history.
  writeFileSync(file, [header, ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    { flag: 'wx' });
}
function append(message) {
  const entry = { type: 'message', id: 'entry-' + (++entryCount),
    parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), message };
  entries.push(entry);
  if (!ephemeral && existsSync(file)) appendFileSync(file, JSON.stringify(entry) + '\n');
  else if (message.role === 'assistant') persistNewSession();
  return entry;
}
function response(command, data = {}) {
  write({ id: command.id, type: 'response', command: command.type, success: true, data });
}
function settled(text = 'Native response', aborted = false, failed = false) {
  clearTimeout(timeout);
  if (!run) return;
  const message = { role: 'assistant', content: [{ type: 'text', text }],
    stopReason: aborted ? 'aborted' : failed ? 'error' : 'stop',
    ...(failed ? { errorMessage: 'Native provider failed' } : {}),
    timestamp: Date.now(), model: model.id, provider: model.provider,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  if (run.command.message === 'missing-stop-reason') delete message.stopReason;
  append(message);
  write({ type: 'message_end', message });
  write({ type: 'turn_end', message, toolResults: [] });
  write({ type: 'agent_end', messages: [message], willRetry: false });
  run = undefined;
  write({ type: 'agent_settled', aborted });
}
function start(command) {
  if (run) throw new Error('Mock refuses a second prompt while running');
  if (command.message === 'handled') return response(command, { disposition: 'handled' });
  if (command.message === 'queued') return response(command, { disposition: 'queued' });
  if (command.message === 'delayed-user' && !command._delayedAccepted) {
    run = { command };
    log({ type: 'mock-phase', phase: 'prompt-ack', commandId: command.id });
    response(command, { disposition: 'started' });
    timeout = setTimeout(() => { run = undefined; start({ ...command, _delayedAccepted: true }); }, 20);
    return;
  }
  const user = { role: 'user', content: [
    { type: 'text', text: command.message }, ...(command.images ?? []) ], timestamp: Date.now() };
  append(user);
  run = { command, dialogId: undefined };
  write({ type: 'agent_start' });
  write({ type: 'message_end', message: user });
  if (command._delayedAccepted) log({ type: 'mock-phase', phase: 'user-end', commandId: command.id });
  else response(command, { disposition: 'started' });
  if (command.message === 'crash') {
    process.stderr.write('Mock unexpected exit\n');
    process.exit(13);
  }
  if (command.message.startsWith('dialog-')) {
    const timed = command.message === 'dialog-timeout';
    const method = timed ? 'confirm' : command.message.slice('dialog-'.length);
    const id = randomUUID();
    run.dialogId = id; run.dialogMethod = method;
    write({ type: 'extension_ui_request', id, method, title: 'Native extension question',
      ...(method === 'confirm' ? { message: 'Please confirm' } : {}),
      ...(method === 'select' ? { options: ['First', 'Second'] } : {}),
      ...(timed ? { timeout: 100 } : {}) });
    if (timed) timeout = setTimeout(() => settled('Dialog expired'), 250);
    return;
  }
  write({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
  write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0,
    delta: 'Native\u2028stream\u2029text' }, usage: {} });
  if (command.message === 'wait') return;
  if (command.message === 'continue-after-end') {
    const intermediate = { role: 'assistant', content: [{ type: 'text', text: 'Low-level completion' }],
      stopReason: 'stop', timestamp: Date.now(), model: model.id };
    append(intermediate);
    write({ type: 'message_end', message: intermediate });
    write({ type: 'turn_end', message: intermediate, toolResults: [] });
    write({ type: 'agent_end', messages: [intermediate], willRetry: false });
    timeout = setTimeout(() => {
      write({ type: 'agent_start' });
      write({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } });
      write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0,
        delta: ' continued' }, usage: {} });
      settled('Final after continuation');
    }, 250);
    return;
  }
  timeout = setTimeout(() => settled(command.message === 'provider-error' ? '' : 'Native response',
    command.message === 'aborted', command.message === 'provider-error'), 15);
}
newSession();
if (args.includes('--session')) {
  file = option('--session');
  // Fixture files are complete LF records. Use split2 here as on the native wire.
  const records = [];
  const parser = split(/\n/);
  parser.on('data', (line) => { if (line.trim()) records.push(JSON.parse(line)); });
  parser.end(readFileSync(file));
  header = records.shift(); entries = records; entryCount = entries.length;
}
const parser = split(/\n/, (line) => JSON.parse(line), { maxLength: 24 * 1024 * 1024 });
process.stdin.pipe(parser);
parser.on('data', (command) => {
  log(command);
  try {
    if (command.jsonrpc !== undefined) throw new Error('This is not JSON-RPC');
    if (command.type === 'extension_ui_response') {
      if (!run || command.id !== run.dialogId) throw new Error('Wrong native dialog ID');
      settled('Dialog answered: ' + JSON.stringify(command));
      return;
    }
    if (typeof command.id !== 'string' || ids.has(command.id)) throw new Error('Non-unique command ID');
    ids.add(command.id);
    switch (command.type) {
      case 'get_state': return response(command, state());
      case 'get_entries': return response(command, { entries, leafId: entries.at(-1)?.id ?? null });
      case 'get_available_models': return response(command, { models: [model] });
      case 'get_available_thinking_levels': return response(command, { levels: ['off', 'minimal', 'low', 'medium', 'high'] });
      case 'set_model':
        if (command.provider !== model.provider || command.modelId !== model.id) throw new Error('Model unavailable');
        return response(command, model);
      case 'set_thinking_level': thinkingLevel = command.level; return response(command, { level: thinkingLevel });
      case 'new_session': newSession(command.parentSession); return response(command, { cancelled: false });
      case 'prompt': return start(command);
      case 'abort': settled('Aborted by owner', true); return response(command);
      case 'clone':
      case 'fork': {
        if (run) throw new Error('Cannot fork active turn');
        if (command.type === 'clone' && fixtureConfig.cancelClone) return response(command, { cancelled: true });
        const sourceFile = file;
        const sourceEntries = [...entries];
        const anchor = command.type === 'fork' ? sourceEntries.findIndex((entry) => entry.id === command.entryId) : sourceEntries.length;
        if (anchor < 0 || (command.type === 'fork' && sourceEntries[anchor]?.message?.role !== 'user')) throw new Error('Fork entry unavailable');
        newSession(sourceFile);
        entries = command.type === 'fork' ? sourceEntries.slice(0, anchor) : sourceEntries;
        entryCount = entries.length;
        persistNewSession();
        return response(command, { cancelled: false,
          ...(command.type === 'fork' ? { text: sourceEntries[anchor]?.message?.content?.[0]?.text ?? '' } : {}) });
      }
      default: throw new Error('Unknown native command ' + command.type);
    }
  } catch (error) {
    write({ id: command.id, type: 'response', command: command.type, success: false, error: error.message });
  }
});
parser.on('error', (error) => { process.stderr.write(error.message); process.exit(6); });
process.stdin.on('end', () => {
  clearTimeout(timeout); log({ type: 'eof', pid: process.pid }); process.exit(0);
});
process.on('SIGTERM', () => {
  clearTimeout(timeout); log({ type: 'signal', signal: 'SIGTERM', pid: process.pid }); process.exit(0);
});
`;
