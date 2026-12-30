import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { ReplyModel } from '@ai-pier/core';
import { createAgyAppAdapter } from '../src/app.ts';
import type { AgyAppBridge } from '../src/app-bridge.ts';
import { mergeAppModels } from '../src/app-models.ts';
import { executeAppSend } from '../src/app-send.ts';
import { currentSelection, resolveAcpSelection } from '../src/protocol.ts';
import { emptySnapshot } from '../src/app-overlay.ts';
import { seedAppDb } from './app-fixture.ts';

function transcriptRows(
  entries: Array<{ role: 'user' | 'assistant'; text: string; model?: string; at: string }>,
): string {
  return (
    entries
      .map((entry, index) => {
        if (entry.role === 'user') {
          return JSON.stringify({
            step_index: index,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: entry.at,
            content: `<USER_REQUEST>\n${entry.text}\n</USER_REQUEST>`,
          });
        }
        return JSON.stringify({
          step_index: index,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: entry.at,
          ...(entry.model && { model: entry.model }),
          content: entry.text,
        });
      })
      .join('\n') + '\n'
  );
}

test('currentSelection and resolveAcpSelection normalize -tiered- variants and cold-start slugs', () => {
  const catalogModels: ReplyModel[] = [
    {
      id: 'gemini-4-hydrogen',
      name: 'Gemini Hydrogen',
      aliases: ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-high'],
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'high', description: 'High' },
      ],
      defaultEffort: 'high',
      acceptsImages: true,
    },
    {
      id: 'gemini-4-neon',
      name: 'Gemini Neon',
      aliases: ['gemini-4-neon-high', 'gemini-4-neon-xhigh'],
      efforts: [
        { id: 'high', description: 'High' },
        { id: 'xhigh', description: 'XHigh' },
      ],
      defaultEffort: 'high',
      acceptsImages: true,
    },
  ];

  assert.deepEqual(currentSelection(catalogModels, 'gemini-4-hydrogen-tiered-high'), {
    model: 'gemini-4-hydrogen',
    effort: 'high',
  });
  assert.deepEqual(currentSelection([], 'gemini-4-hydrogen-tiered-high'), {
    model: 'gemini-4-hydrogen',
    effort: 'high',
  });
  assert.deepEqual(currentSelection([], 'gemini-4-neon-xhigh'), {
    model: 'gemini-4-neon',
    effort: 'xhigh',
  });

  const merged = mergeAppModels(
    { controls: { model: true, effort: true }, models: catalogModels },
    'gemini-4-hydrogen-tiered-high',
  );
  assert.deepEqual(merged.current, { model: 'gemini-4-hydrogen', effort: 'high' });

  const resolved = resolveAcpSelection(merged, { model: 'gemini-4-hydrogen-tiered-high' });
  assert.deepEqual(resolved, { model: 'gemini-4-hydrogen', effort: 'high' });
});

test('agy-app preserves persisted model across restarts, callbacks, desktop switches, and steer fast path', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agy-app-model-persist-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const cwd = join(root, 'workspace');
  const nativeId = randomUUID();
  const logsDir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await mkdir(cwd, { recursive: true });

  seedAppDb(profile, [
    {
      id: nativeId,
      title: 'Model Persistence Session',
      cwd,
      status: 'CASCADE_RUN_STATUS_IDLE',
      updatedAt: '2026-12-30T10:00:00.000Z',
      appDataDir: basename(profile),
    },
  ]);

  const transcriptPath = join(logsDir, 'transcript_full.jsonl');
  await writeFile(
    transcriptPath,
    transcriptRows([
      { role: 'user', text: 'Initial prompt', at: '2026-12-30T10:00:00.000Z' },
      {
        role: 'assistant',
        text: 'Initial reply',
        model: 'gemini-4-neon-xhigh',
        at: '2026-12-30T10:00:02.000Z',
      },
    ]),
  );

  const sentPayloads: Array<{ conversationId: string; text: string; model?: string }> = [];
  const healthForceCalls: boolean[] = [];
  const bridge: AgyAppBridge = {
    async health(force = false) {
      healthForceCalls.push(force);
      return { ok: true, protocolVersion: 1, canSend: true, canCreate: true };
    },
    async send(input) {
      sentPayloads.push({
        conversationId: input.conversationId,
        text: input.text,
        ...(input.model !== undefined && { model: input.model }),
      });
      return { conversationId: input.conversationId };
    },
    async create() {
      throw new Error('unexpected create');
    },
  };

  // Cold-start instance (simulates Pier restart with empty modelCache)
  const adapter1 = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter1.close?.());

  const coldDetail = await adapter1.read(nativeId);
  assert.equal(coldDetail.lastReplyModel, 'gemini-4-neon-xhigh');
  assert.deepEqual(coldDetail.replySelection, { model: 'gemini-4-neon', effort: 'xhigh' });

  // Plain follow-up / automated callback without explicit settings must inherit --model
  await adapter1.send(nativeId, 'Automated callback without settings', [], undefined, {
    requestId: randomUUID(),
  });
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0]?.model, 'gemini-4-neon-xhigh');

  // Native desktop user switches model on disk -> next send respects desktop's new model
  await writeFile(
    transcriptPath,
    transcriptRows([
      { role: 'user', text: 'Initial prompt', at: '2026-12-30T10:00:00.000Z' },
      {
        role: 'assistant',
        text: 'Initial reply',
        model: 'gemini-4-neon-xhigh',
        at: '2026-12-30T10:00:02.000Z',
      },
      { role: 'user', text: 'Desktop prompt', at: '2026-12-30T10:05:00.000Z' },
      {
        role: 'assistant',
        text: 'Desktop reply',
        model: 'gemini-4-hydrogen-tiered-high',
        at: '2026-12-30T10:05:03.000Z',
      },
    ]),
  );

  // Fresh adapter instance after another restart
  const adapter2 = createAgyAppAdapter({
    profile,
    bridge,
    watchFiles: false,
    checkWriters: async () => new Set(),
  });
  t.after(() => adapter2.close?.());

  const detailAfterDesktop = await adapter2.read(nativeId);
  assert.equal(detailAfterDesktop.lastReplyModel, 'gemini-4-hydrogen-tiered-high');
  assert.deepEqual(detailAfterDesktop.replySelection, {
    model: 'gemini-4-hydrogen',
    effort: 'high',
  });

  await adapter2.send(nativeId, 'Reply after desktop switch', [], undefined, {
    requestId: randomUUID(),
  });
  assert.equal(sentPayloads[1]?.model, 'gemini-4-hydrogen-tiered-high');

  // Steer fast path: reuses cached health (force=false) and preserves current model
  healthForceCalls.length = 0;
  await adapter2.send(nativeId, 'Steer message while running', [], undefined, {
    requestId: randomUUID(),
    delivery: { mode: 'steer', turnId: 'turn-0' },
  });
  assert.deepEqual(healthForceCalls, [false]);
  assert.equal(sentPayloads[2]?.model, 'gemini-4-hydrogen-tiered-high');
});

test('executeAppSend steer fast path skips disk reads when steer context is cached', async () => {
  const sent: Array<{ conversationId: string; text: string; model?: string }> = [];
  let healthForce: boolean | undefined;
  const nativeId = randomUUID();
  await executeAppSend(
    {
      // Non-existent profile proves steer fast path does not touch transcript files on disk.
      profile: '/nonexistent-profile-should-not-be-read',
      readOnlyReason: 'read-only',
      bridge: {
        async health() {
          return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
        },
        async send(input) {
          sent.push(input);
          return { conversationId: input.conversationId };
        },
        async create() {
          throw new Error('unexpected');
        },
      },
      hasListeners: () => false,
      requireSession: async () => ({
        nativeId,
        title: 'Cached',
        cwd: '/tmp',
        updatedAt: '2026-12-30T10:00:00.000Z',
      }),
      probeHealth: async (force) => {
        healthForce = force;
        return { ok: true, protocolVersion: 1, canSend: true, canCreate: false };
      },
      discoverModels: async () => ({ controls: { model: true, effort: false }, models: [] }),
      peekSteerContext: () => ({
        lastReplyModel: 'gemini-4-neon-xhigh',
        baseTurnCount: 1,
        baseMessageCount: 2,
        baseAnchor: undefined,
      }),
      enqueuePendingTurn: () => undefined,
      prepareSendBaseline: () => {
        throw new Error('steer must not prepare baseline');
      },
      reconcileNow: async () => {
        throw new Error('steer must not reconcile');
      },
      notifySubmitted: () => {},
    },
    nativeId,
    'Fast steer',
    [],
    undefined,
    { requestId: randomUUID(), delivery: { mode: 'steer', turnId: 'turn-0' } },
  );

  assert.equal(healthForce, false);
  assert.deepEqual(sent, [
    { conversationId: nativeId, text: 'Fast steer', model: 'gemini-4-neon-xhigh' },
  ]);
  assert.ok(emptySnapshot().messages.length === 0);
});
