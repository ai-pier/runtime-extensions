import assert from 'node:assert/strict';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { glob, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Browser } from 'playwright';
import { connectCodex, type CodexRpc } from '../packages/codex/src/transport.ts';
import type { PierClient, Operation, Receipt, SessionList } from '../packages/sdk/src/index.ts';
import { claudeModel, codexModel } from './fixtures/model-endpoints.ts';

const exec = promisify(execFile);
const pierCli = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
type ConversationRead = Awaited<ReturnType<PierClient['readConversation']>>;

async function cli<T>(cwd: string, env: NodeJS.ProcessEnv, args: string[], input?: string) {
  const execution = exec(process.execPath, [pierCli, ...args], { cwd, env, timeout: 20_000 });
  execution.child.stdin!.end(input);
  return JSON.parse((await execution).stdout) as T;
}
async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
async function stop(child?: ChildProcess) {
  if (!child || child.exitCode !== null || child.signalCode || !child.pid) return;
  const terminated = once(child, 'close');
  child.kill('SIGKILL');
  await terminated;
}
async function waitReady(check: () => Promise<boolean>, what: string, diagnostics: () => string) {
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + what + '. ' + diagnostics());
}
interface ThreadRead {
  thread: {
    id: string;
    status: { type: string };
    turns: { id: string; status: string; items: unknown[] }[];
  };
}

test(
  'the Web and a main agent discover and continue their selected original Claude and Codex sessions',
  {
    skip: process.env.PIER_NATIVE_WEB !== '1',
    timeout: 150_000,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'adl-web-'));
    const project = join(root, 'project');
    const claudeDir = join(root, 'claude');
    const codexDir = join(root, 'codex');
    const bin = join(root, 'bin');
    const socket = join(root, 'codex.sock');
    const endpoint = 'unix://' + socket;
    const claudeSeed = 'Remember the support ticket bluejay-534.';
    const claudeFirst = 'I recorded bluejay-534.';
    const codexSeed = 'Remember the report group finch-875.';
    const codexFirst = 'I recorded finch-875.';
    const codexNotes = ['Azure', 'Birch', 'Cedar', 'Dune'];
    const codexNoteReply = (note: string) => `I recorded the ${note} note.`;
    const codexLatest = codexNoteReply(codexNotes.at(-1)!);
    const browserQuestion = 'Confirm native Codex browser routing.';
    const browserAnswer = 'Confirmed legacy browser routing.';
    const agentQuestion = 'Which report group did I give you?';
    const agentAnswer = 'Your original report group is finch-875.';
    const followup = 'Which support ticket did I give you?';
    const reply = 'Your original ticket is bluejay-534.';
    const nextClaudePrompt = 'Use the ticket number from this same conversation once more.';
    const nextClaudeReply = 'Confirmed again: bluejay-534.';
    const switchedClaudePrompt = 'Confirm the same ticket with this turn’s new permission mode.';
    const switchedClaudeReply = 'Ticket confirmed with new settings.';
    const claudeId = randomUUID();
    const claudeOwners: number[] = [];
    let originalContext = false;
    const claudeHandler = claudeModel((context) => {
      if (!context.includes(followup)) return claudeFirst;
      const registrations = join(claudeDir, 'sessions');
      const owner = readdirSync(registrations)
        .filter((name) => /^\d+\.json$/.test(name))
        .map((name) => JSON.parse(readFileSync(join(registrations, name), 'utf8')))
        .find(({ sessionId }) => sessionId === claudeId);
      assert.ok(owner?.pid, 'each browser turn has a registered native writer for this session');
      claudeOwners.push(owner.pid);
      if (context.includes(switchedClaudePrompt)) return switchedClaudeReply;
      if (context.includes(nextClaudePrompt)) {
        assert.ok(context.includes(reply), 'the second submission receives prior native context');
        return nextClaudeReply;
      }
      originalContext = context.includes(claudeSeed) && context.includes(claudeFirst);
      return reply;
    });
    let codexFollowups = 0,
      codexContext = false,
      browserContext = false;
    const codexHandler = codexModel((context) => {
      if (context.includes(agentQuestion)) {
        codexFollowups++;
        codexContext = context.includes(codexSeed) && context.includes(codexFirst);
        return agentAnswer;
      }
      if (context.includes(browserQuestion)) {
        browserContext = context.includes(codexSeed) && context.includes(codexFirst);
        return browserAnswer;
      }
      const note = codexNotes.findLast((name) => context.includes(`Acknowledge the ${name} note.`));
      return note ? codexNoteReply(note) : codexFirst;
    });
    const model = createServer((req, res) =>
      req.url?.endsWith('/responses') ? codexHandler(req, res) : claudeHandler(req, res),
    );
    let daemon: ChildProcess | undefined, owner: ChildProcess | undefined;
    let native: CodexRpc | undefined, browser: Browser | undefined;
    try {
      await Promise.all([project, claudeDir, codexDir, bin].map((path) => mkdir(path)));
      for (const [name, path] of [
        ['claude', process.env.PIER_CLAUDE_BIN],
        ['codex', process.env.PIER_CODEX_BIN],
      ] as const) {
        if (path && path !== name) {
          assert.ok(isAbsolute(path), 'custom native executable must use an absolute path');
          await symlink(path, join(bin, name));
        }
      }
      const provider = 'http://127.0.0.1:' + (await listen(model));
      const reserve = createServer();
      const port = await listen(reserve);
      await close(reserve);
      // Deliberate allowlist: no credential, proxy, agent configuration or MCP environment is inherited.
      const env: NodeJS.ProcessEnv = {
        PATH: bin + delimiter + process.env.PATH,
        PIER_RUNTIME_CONFIG: process.env.PIER_RUNTIME_CONFIG,
        HOME: root,
        XDG_CONFIG_HOME: join(root, 'config'),
        CLAUDE_CONFIG_DIR: claudeDir,
        CODEX_HOME: codexDir,
        PIER_PROJECTS: JSON.stringify([project]),
        PIER_STATE_DIR: join(root, 'pier'),
        PIER_CODEX_ENDPOINT: endpoint,
        PIER_PORT: String(port),
        ANTHROPIC_API_KEY: 'loopback-fixture',
        ANTHROPIC_BASE_URL: provider,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
        NO_PROXY: '127.0.0.1,localhost',
        CI: '1',
        LANG: 'C.UTF-8',
      };
      await writeFile(
        join(codexDir, 'config.toml'),
        [
          'model_provider = "fixture"',
          'model = "fixture"',
          'approval_policy = "on-request"',
          'sandbox_mode = "read-only"',
          '[model_providers.fixture]',
          'name = "Fixture"',
          'base_url = "' + provider + '/v1"',
          'wire_api = "responses"',
          'requires_openai_auth = false',
          'supports_websockets = false',
          'request_max_retries = 0',
          'stream_max_retries = 0',
        ].join('\n'),
      );

      await exec(
        'claude',
        ['--print', '--session-id', claudeId, '--tools', '', '--output-format', 'json', claudeSeed],
        { cwd: project, env, timeout: 40_000, maxBuffer: 1024 * 1024 },
      );
      for (const note of ['Alpha', 'Bravo', 'Charlie', 'Delta']) {
        await exec(
          'claude',
          [
            '--print',
            '--resume',
            claudeId,
            '--tools',
            '',
            '--output-format',
            'json',
            `Acknowledge test note ${note}.`,
          ],
          { cwd: project, env, timeout: 40_000, maxBuffer: 1024 * 1024 },
        );
      }
      owner = spawn('codex', ['app-server', '--listen', endpoint], {
        cwd: project,
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let ownerLog = '';
      owner.on('error', (e) => {
        ownerLog = e.message;
      });
      owner.stderr!.on('data', (chunk) => {
        ownerLog = (ownerLog + chunk).slice(-1000);
      });
      await waitReady(
        () =>
          stat(socket).then(
            (info) => info.isSocket(),
            () => false,
          ),
        'Codex socket',
        () => ownerLog,
      );
      native = await connectCodex(
        { home: codexDir, executable: 'codex', endpoint, experimentalApi: true },
        () => {},
      );
      const started = (await native.request('thread/start', {
        cwd: project,
        historyMode: 'legacy',
      })) as { thread: { id: string; historyMode: string } };
      assert.equal(started.thread.historyMode, 'legacy');
      const codexId = started.thread.id;
      const original = () =>
        native!.request('thread/read', {
          threadId: codexId,
          includeTurns: true,
        }) as Promise<ThreadRead>;
      await native.request('turn/start', {
        threadId: codexId,
        input: [{ type: 'text', text: codexSeed }],
      });
      await waitReady(
        async () => {
          const { thread } = await original();
          return (
            thread.status.type === 'idle' &&
            thread.turns.some(
              (turn) =>
                turn.status === 'completed' && JSON.stringify(turn.items).includes(codexFirst),
            )
          );
        },
        'persisted original Codex reply',
        () => ownerLog,
      );
      for (const note of codexNotes) {
        await native.request('turn/start', {
          threadId: codexId,
          input: [{ type: 'text', text: `Acknowledge the ${note} note.` }],
        });
        await waitReady(
          async () => {
            const { thread } = await original();
            const last = thread.turns.at(-1);
            return (
              thread.status.type === 'idle' &&
              last?.status === 'completed' &&
              JSON.stringify(last.items).includes(codexNoteReply(note))
            );
          },
          'persisted original Codex note',
          () => ownerLog,
        );
      }
      const before = (await original()).thread.turns;

      daemon = spawn(process.execPath, [pierCli, 'serve'], {
        cwd: project,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let daemonLog = '';
      const record = (chunk: Buffer) => {
        daemonLog = (daemonLog + chunk).slice(-3000);
      };
      daemon.stdout!.on('data', record);
      daemon.stderr!.on('data', record);
      daemon.on('error', (e) => {
        daemonLog = e.message;
      });
      await waitReady(
        async () => daemonLog.includes('Server listening'),
        'production daemon',
        () => daemonLog,
      );
      const { stdout: authenticated } = await exec(process.execPath, [pierCli, 'open', '--print'], {
        cwd: project,
        env,
        timeout: 10_000,
      });
      const privateUrl = authenticated.trim();
      assert.equal(new URL(privateUrl).origin, 'http://127.0.0.1:' + port);
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
      page.setDefaultTimeout(25_000);
      await page.goto(privateUrl);
      const rows = page.getByTestId('session-row');
      const claudeRow = rows.filter({ hasText: 'Claude Code' });
      const codexRow = rows.filter({ hasText: 'Codex' });
      await claudeRow.waitFor();
      await codexRow.waitFor();
      assert.equal(await rows.count(), 2);
      assert.ok((await claudeRow.getAttribute('data-session-id'))?.endsWith(claudeId));
      assert.ok((await codexRow.getAttribute('data-session-id'))?.endsWith(codexId));
      const transcript = page.getByTestId('transcript');
      await codexRow.click();
      await transcript.getByText(codexLatest, { exact: true }).waitFor();
      const firstCodexAnswer = transcript.getByText(codexFirst, { exact: true });
      assert.equal(await firstCodexAnswer.count(), 0);
      await transcript.getByRole('button', { name: '查看更早的消息', exact: true }).click();
      await firstCodexAnswer.waitFor();
      await claudeRow.click();
      await transcript.getByText('Acknowledge test note Delta.', { exact: true }).waitFor();
      const oldestClaudePrompt = transcript.getByText(claudeSeed, { exact: true });
      assert.equal(await oldestClaudePrompt.count(), 0);
      await transcript.getByRole('button', { name: '查看更早的消息', exact: true }).click();
      await oldestClaudePrompt.waitFor();
      await page.getByTestId('reply-input').fill(followup);
      await page.getByTestId('send').click();
      await transcript.getByText(reply, { exact: true }).waitFor({ timeout: 50_000 });
      assert.equal(await oldestClaudePrompt.count(), 1);
      assert.ok(
        originalContext,
        'native model saw both prior turns when continuing the original session',
      );
      await page.getByTestId('reply-input').fill(nextClaudePrompt);
      await page.getByTestId('send').click();
      await transcript.getByText(nextClaudeReply, { exact: true }).waitFor();
      assert.equal(claudeOwners.length, 2);
      assert.equal(
        claudeOwners[1],
        claudeOwners[0],
        'the second Web turn reused the native process',
      );
      await page.getByRole('button', { name: '权限模式', exact: true }).click();
      await page.getByRole('menuitemradio', { name: /自动接受编辑/ }).click();
      await page.getByTestId('reply-input').fill(switchedClaudePrompt);
      await page.getByTestId('send').click();
      await transcript.getByText(switchedClaudeReply, { exact: true }).waitFor();
      assert.equal(claudeOwners.length, 3);
      assert.notEqual(
        claudeOwners[2],
        claudeOwners[1],
        'changed launch settings start a new owner',
      );

      const files: string[] = [];
      for await (const path of glob('**/' + claudeId + '.jsonl', {
        cwd: join(claudeDir, 'projects'),
      }))
        files.push(path);
      assert.equal(files.length, 1, 'single original native Claude transcript');
      const lines = (await readFile(join(claudeDir, 'projects', files[0]), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      for (const [role, msg] of [
        ['user', followup],
        ['assistant', reply],
      ]) {
        assert.ok(
          lines.some(
            (line) =>
              line.sessionId === claudeId &&
              line.type === role &&
              (line.message.content === msg ||
                (Array.isArray(line.message.content) &&
                  line.message.content.some((part: { text?: string }) => part.text === msg))),
          ),
          'native Claude transcript includes ' + role + ' follow-up',
        );
      }
      await codexRow.click();
      await transcript.getByText(codexLatest, { exact: true }).waitFor();
      assert.equal(await transcript.getByText(reply, { exact: true }).count(), 0);
      assert.deepEqual(
        (await original()).thread.turns,
        before,
        'other native thread received no new turn',
      );
      await page.getByTestId('reply-input').fill(browserQuestion);
      await page.getByTestId('send').click();
      await transcript.getByText(browserAnswer, { exact: true }).waitFor();
      assert.ok(
        browserContext,
        'browser continuation sees the original context outside its visible window',
      );

      // Hold the real Vue view open: its cached detail must update via the subscribed native event.
      await page.getByLabel('会话信息', { exact: true }).click();
      await page.getByRole('link', { name: '用 Vue 版查看' }).click();
      const vueTranscript = page.getByRole('region', { name: '会话记录' });
      await vueTranscript.getByText(browserAnswer, { exact: true }).waitFor();

      // An independent main agent only knows the user's search term. Every CLI command is a new process.
      const claudeHistory = join(claudeDir, 'projects', files[0]);
      const untouchedClaude = await readFile(claudeHistory);
      const found = await cli<SessionList>(project, env, [
        'find',
        'finch-875',
        '--agent',
        'codex',
        '--limit',
        '1',
      ]);
      assert.deepEqual(found.issues, []);
      assert.equal(found.sessions.length, 1);
      const target = found.sessions[0];
      assert.equal(target.nativeId, codexId);
      const read = (revision?: string) =>
        cli<ConversationRead>(project, env, [
          'read',
          target.id,
          ...(revision ? ['--if-revision', revision] : []),
        ]);
      const firstRead = await read();
      assert.ok(firstRead.changed);
      assert.equal(firstRead.conversation.session.id, target.id);
      assert.equal(firstRead.conversation.access.mode, 'reply');
      assert.ok(
        firstRead.conversation.exchanges
          .flatMap((e) => e.messages)
          .some((m) => m.role === 'assistant' && m.text === browserAnswer),
      );
      assert.deepEqual(await read(firstRead.revision), {
        changed: false,
        revision: firstRead.revision,
      });

      const operationId = randomUUID();
      const send = () =>
        cli<Receipt>(project, env, ['send', target.id, '--request-id', operationId], agentQuestion);
      const delivered = await send();
      assert.equal(delivered.nativeId, codexId);
      assert.ok(delivered.turnId);
      const traced = await cli<Operation>(project, env, ['trace', operationId]);
      assert.equal(traced.requestId, operationId);
      assert.equal(traced.sessionId, target.id);
      assert.equal(traced.kind, 'message');
      assert.equal(traced.state, 'completed');
      assert.deepEqual(traced.receipt, delivered);
      assert.deepEqual(
        await send(),
        delivered,
        'same request from another CLI process returns the original receipt',
      );

      // A dispatch receipt acknowledges routing. The native turn is the authority on model completion.
      await waitReady(
        async () => {
          const { thread } = await original();
          return thread.turns.some(
            (turn) => turn.id === delivered.turnId && turn.status === 'completed',
          );
        },
        'completion of the reported native Codex turn',
        () => ownerLog,
      );
      const nativeTurns = (await original()).thread.turns;
      assert.deepEqual(nativeTurns.slice(0, before.length), before);
      assert.equal(nativeTurns.length, before.length + 2);
      assert.match(
        JSON.stringify(nativeTurns[before.length].items),
        /Confirmed legacy browser routing/,
      );
      const persisted = nativeTurns.at(-1);
      assert.ok(persisted);
      assert.equal(persisted.id, delivered.turnId);
      for (const text of [agentQuestion, agentAnswer]) {
        assert.ok(
          persisted.items.some((item) => JSON.stringify(item).includes(text)),
          'the original Codex turn persisted ' + text,
        );
      }
      assert.equal(codexFollowups, 1, 'replaying the send did not call the native model twice');
      assert.ok(codexContext, 'Codex resumed the original prompt and answer');
      const fresh = await read(firstRead.revision);
      assert.ok(fresh.changed);
      assert.notEqual(fresh.revision, firstRead.revision);
      const exchange = fresh.conversation.exchanges.at(-1);
      assert.ok(exchange);
      assert.equal(exchange.turnId, delivered.turnId);
      assert.equal(exchange.turnStatus, 'completed');
      assert.deepEqual(
        exchange.messages
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          .map((m) => [m.role, m.text]),
        [
          ['user', agentQuestion],
          ['assistant', agentAnswer],
        ],
      );
      assert.deepEqual(await read(fresh.revision), { changed: false, revision: fresh.revision });
      await vueTranscript.getByText(agentQuestion, { exact: true }).waitFor();
      await vueTranscript.getByText(agentAnswer, { exact: true }).waitFor();

      assert.deepEqual(
        await readFile(claudeHistory),
        untouchedClaude,
        'the Claude transcript was not touched by the main agent',
      );
    } finally {
      await browser?.close();
      await stop(daemon);
      await native?.close?.();
      await stop(owner);
      if (model.listening) await close(model);
      await rm(root, { recursive: true, force: true });
    }
  },
);
