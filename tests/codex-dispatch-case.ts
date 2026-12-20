import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createCodexAdapter, type CodexRpc } from '../packages/codex/src/index.ts';
import { PierService, runtimeSourcePrefix } from '../packages/core/src/service.ts';
import { pierMcpServers, PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

const [dir, phase, acceptedId, unknownId] = process.argv.slice(2);
const reopen = phase === 'reopen';
const writes: string[] = [];
const observers = new Set<(frame: unknown) => void>();
const publish = (frame: unknown) => {
  for (const observe of observers) observe(frame);
};
const nativeIds = ['child', 'unconfirmed'];
const threads = new Set(reopen ? ['lead', ...nativeIds] : ['lead']);
let pending: string | undefined;
const header = (id: string) => ({
  id,
  cwd: dir,
  updatedAt: 1_700_000_000,
  preview: id,
  status: { type: id === 'lead' ? 'idle' : 'active' },
});
const message = (text: string) => ({
  id: 'input',
  type: 'userMessage',
  content: [{ type: 'text', text }],
});
const rpc: CodexRpc = {
  observe(listener) {
    observers.add(listener);
    return () => observers.delete(listener);
  },
  async request(method, params) {
    if (method === 'thread/list') return { data: [...threads].map(header) };
    if (method === 'thread/loaded/list') return { data: [...threads] };
    if (method === 'model/list') return { data: [] };
    if (method === 'thread/start') {
      writes.push(method);
      assert.ok(pending);
      threads.add(pending);
      return { thread: header(pending) };
    }
    const id = String(params.threadId);
    assert.ok(threads.has(id));
    const turnId = 'turn-' + id;
    if (method === 'turn/start') {
      writes.push(method);
      assert.equal(id, pending);
      assert.ok(Array.isArray(params.input) && params.input.length === 1);
      const block: unknown = params.input[0];
      assert.ok(block && typeof block === 'object' && 'text' in block);
      const { text } = block;
      assert.ok(typeof text === 'string' && text.includes('task-' + id));
      await writeFile(join(dir, id + '.txt'), text, { flag: 'wx' });
      if (id === 'child') {
        setImmediate(() =>
          publish({
            method: 'item/completed',
            params: { threadId: id, turnId, item: message(text) },
          }),
        );
      } else {
        // Disconnect before the first item. A later session read cannot prove this operation.
        setImmediate(() => publish(null));
      }
      return { turn: { id: turnId } };
    }
    assert.equal(method, 'thread/read');
    const visible = id !== 'lead' && id !== pending && params.includeTurns;
    const turns = visible
      ? [
          {
            id: turnId,
            status: 'inProgress',
            items: [message(await readFile(join(dir, id + '.txt'), 'utf8'))],
          },
        ]
      : [];
    return { thread: { ...header(id), turns } };
  },
};

const journal = new SendJournal(dir);
const mcp = journal.sessionMcp(dir, (access) => pierMcpServers({ access }));
const adapter = createCodexAdapter({ home: dir, rpc, mcp });
const service = new PierService([{ adapter, source: dir }], () => true);
const daemon = buildServer({ service, journal, plugins: [createMattersPlugin()] });
try {
  const baseUrl = await daemon.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const api = new MattersClient(client);
  const source = runtimeSourcePrefix('codex', dir);
  const supervisorSessionId = source + '.lead';
  const matter = reopen
    ? (await api.listMatters())[0]
    : await api.createMatter({ title: 'Dispatch' });
  if (!reopen)
    await api.assignSessionMatter(matter.id, {
      sessionId: supervisorSessionId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

  for (const id of nativeIds) {
    const accepted = id === 'child';
    const requestId = accepted ? acceptedId : unknownId;
    const sessionId = source + '.' + id;
    const receipt = { nativeId: id, turnId: 'turn-' + id, sessionId };
    const request = {
      matterId: matter.id,
      supervisorSessionId,
      requestId,
      text: 'task-' + id,
      goal: 'verify-' + id,
    };
    async function verify() {
      const op = await client.operation(requestId);
      const context = await api.sessionMatterContext(sessionId);
      const links = await api.listDelegations({ matterId: matter.id, childSessionId: sessionId });
      assert.equal(op.state, accepted ? 'completed' : 'unknown');
      assert.equal(context.bound, accepted);
      assert.equal(links.length, accepted ? 1 : 0);
      if (!accepted) {
        assert.equal(op.error?.code, 'delivery_unknown');
        assert.equal(op.receipt, undefined);
        return;
      }
      assert.deepEqual(op.receipt, receipt);
      assert.ok(context.bound);
      assert.equal(context.matter.id, matter.id);
      assert.equal(context.session?.role, 'member');
      assert.equal(links[0].supervisorSessionId, supervisorSessionId);
      assert.equal(links[0].childSessionId, sessionId);
      return links[0].id;
    }
    // Inspect cold state before the first replay could run any creation hook.
    let delegationId = reopen ? await verify() : undefined;
    if (!reopen) pending = id;
    for (const stage of ['dispatch', 'replay']) {
      const response =
        stage === 'dispatch'
          ? client.requestJson<Awaited<ReturnType<MattersClient['dispatchMatterSession']>>>(
              '/api/agent/tools/matter_dispatch?access=read-write',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(request),
              },
            )
          : api.dispatchMatterSession(request);
      if (accepted) {
        const result = await response;
        assert.deepEqual(result.receipt, receipt);
        assert.ok(result.delegation?.id);
        if (reopen || stage === 'replay') assert.equal(result.delegation.id, delegationId);
        delegationId = result.delegation.id;
      } else {
        await assert.rejects(response, { code: 'delivery_unknown', status: 502 });
      }
      pending = undefined;
      const detail = await client.read(sessionId);
      assert.deepEqual(
        detail.messages.filter((m) => m.role === 'user').map((m) => [m.turnId, m.text]),
        [[receipt.turnId, await readFile(join(dir, id + '.txt'), 'utf8')]],
      );
      assert.equal(await verify(), delegationId);
    }
    await assert.rejects(api.dispatchMatterSession({ ...request, text: 'different input' }), {
      code: 'request_conflict',
      status: 409,
    });
    assert.equal(await verify(), delegationId);
    console.log(JSON.stringify({ requestId, sessionId, delegationId }));
  }
  assert.deepEqual(
    writes,
    reopen ? [] : ['thread/start', 'turn/start', 'thread/start', 'turn/start'],
  );
  assert.equal((await api.listDelegations()).length, 1);
} finally {
  await daemon.close();
}
