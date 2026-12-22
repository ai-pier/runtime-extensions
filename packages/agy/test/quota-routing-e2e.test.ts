import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { QuotaView } from '@ai-pier/core';
import {
  evaluateRoutingDecision,
  routingPolicyPackSchema,
  type RoutingCatalogChannel,
  type RoutingPolicyPack,
  type RoutingQuotaDeviceSnapshot,
} from '@ai-pier/core/routing';
import { normalizeCodexQuota } from '../../codex/src/quota-projection.ts';
import { normalizeAgyQuota } from '../src/cli-quota.ts';
import { parseModelsFromCli } from '../src/protocol.ts';
import { annotateAgyCatalogQuotaGroups } from '../src/quota-model-groups.ts';

const NOW_ISO = '2026-12-22T02:10:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const FRESH_OBS = '2026-12-22T02:09:45.000Z';
const CACHED_10M_OBS = '2026-12-22T02:00:00.000Z';
const RESET_UNIX = Math.floor(Date.parse('2026-12-28T03:30:29.000Z') / 1000);
const RESET_ISO = '2026-12-28T03:30:29.000Z';

function toQuotaView(
  agent: string,
  snapshot: Omit<import('@ai-pier/core').LocalQuotaSnapshot, 'scope'> & {
    scope: { quotaScopeId: string; accountGeneration: string };
  },
  freshness: 'fresh' | 'stale',
): QuotaView {
  const { scope, ...rest } = snapshot;
  const target = {
    deviceId: 'device-local',
    sourceBindingId: `${agent}.012345678901234567890123`,
    owner: { kind: 'runtime' as const, agent },
    ...scope,
  };
  const runtimeSnapshot = { ...rest, target };
  return {
    target,
    current: { kind: 'available', snapshot: runtimeSnapshot },
    lastSnapshot: runtimeSnapshot,
    freshness,
    connectivity: 'online',
    fetchedAt: snapshot.observedAt,
  };
}

test('Real normalizeCodexQuota (17% + credits=0) and normalizeAgyQuota (Gemini 78% vs Claude/GPT 11%) reroute review and debug to Gemini Models', () => {
  const agyModelsStdout = [
    'Fetching available models...',
    'gemini-pro-high\tGemini Pro (High)',
    'gemini-pro-medium\tGemini Pro (Medium)',
    'gemini-flash-low\tGemini Flash (Low)',
    'claude-opus-high\tClaude Opus (High)',
    'claude-opus-medium\tClaude Opus (Medium)',
    'claude-sonnet-medium\tClaude Sonnet (Medium)',
  ].join('\n');
  const rawAgyCatalog = parseModelsFromCli(agyModelsStdout);

  const agyUsageRaw = {
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini Pro, Gemini Flash',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.78,
                reset_time: RESET_ISO,
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.94,
                reset_time: '2026-12-22T06:00:00.000Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus, Claude Sonnet',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.11,
                reset_time: '2026-12-26T03:33:26.000Z',
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  };

  const codexRaw = {
    ordinaryUsageAllowed: true,
    accountId: 'acct-codex-e2e',
    rateLimits: {
      limitId: 'codex',
      limitName: null,
      normalModelSlug: null,
      primary: { usedPercent: 83, windowDurationMins: 10080, resetsAt: RESET_UNIX },
      secondary: null,
      credits: { hasCredits: false, unlimited: false, balance: '0' },
      individualLimit: null,
      spendControlReached: false,
      planType: 'prolite',
      rateLimitReachedType: null,
    },
    rateLimitsByLimitId: null,
  };

  const annotatedAgyCatalog = annotateAgyCatalogQuotaGroups(
    rawAgyCatalog,
    agyUsageRaw.command.data.groups,
  );
  const codexChannel: RoutingCatalogChannel = {
    deviceId: 'device-local',
    sourceBindingId: 'codex.012345678901234567890123',
    agent: 'codex',
    provider: 'native',
    catalog: {
      controls: { model: true, effort: true },
      models: [
        {
          id: 'gpt-5-codex',
          name: 'GPT-5 Codex',
          isDefault: true,
          defaultEffort: 'medium',
          efforts: [
            { id: 'medium', description: 'Medium' },
            { id: 'high', description: 'High' },
          ],
          acceptsImages: true,
        },
      ],
    },
  };
  const agyChannel: RoutingCatalogChannel = {
    deviceId: 'device-local',
    sourceBindingId: 'agy.012345678901234567890123',
    agent: 'agy',
    provider: 'native',
    catalog: annotatedAgyCatalog,
  };

  const policy: RoutingPolicyPack = routingPolicyPackSchema.parse({
    schemaVersion: 1,
    packId: 'e2e-real-projection-pack',
    packVersion: '1.0.0',
    minProtocolVersion: 1,
    defaults: { weeklyReservePercent: 20 },
    roles: {
      review: [
        { agent: 'codex', model: 'gpt-5-codex', effort: 'high' },
        { agent: 'agy', model: 'claude-opus', effort: 'high' },
        { agent: 'agy', model: 'gemini-pro', effort: 'high' },
      ],
      debug: [
        { agent: 'codex', model: 'gpt-5-codex', effort: 'medium' },
        { agent: 'agy', model: 'claude-sonnet', effort: 'medium' },
        { agent: 'agy', model: 'gemini-pro', effort: 'medium' },
      ],
    },
  });

  const revisions = { catalog: 'cat:e2e', policy: 'pol:e2e', preference: 'pref:0' };

  for (const freshness of ['fresh', 'stale'] as const) {
    const obs = freshness === 'fresh' ? FRESH_OBS : CACHED_10M_OBS;
    const codexSnap = normalizeCodexQuota(
      codexRaw,
      { quotaScopeId: 'scope-codex', accountGeneration: 'gen-codex' },
      obs,
    )!;
    const agySnap = normalizeAgyQuota(
      agyUsageRaw,
      { quotaScopeId: 'scope-agy', accountGeneration: 'gen-agy' },
      obs,
      {},
      'Agy CLI',
      rawAgyCatalog.models,
    );

    const quotaDevice: RoutingQuotaDeviceSnapshot = {
      deviceId: 'device-local',
      status: 'ready',
      views: [toQuotaView('codex', codexSnap, freshness), toQuotaView('agy', agySnap, freshness)],
    };

    for (const role of ['review', 'debug'] as const) {
      const decision = evaluateRoutingDecision({
        operation: 'create',
        role,
        channels: [codexChannel, agyChannel],
        quotaDevice,
        policy,
        revisions,
        nowMs: NOW_MS,
      });
      assert.equal(decision.status, 'recommended', `${role}/${freshness}`);
      assert.equal(decision.agent, 'agy', `${role}/${freshness} must leave Codex 17%`);
      assert.equal(
        decision.settings?.model,
        'gemini-pro',
        `${role}/${freshness} must leave Claude/GPT 11% and route to Gemini Models 78%`,
      );
      assert.equal(decision.quota.binding, 'group');
      if (freshness === 'fresh') {
        assert.equal(decision.quota.weeklyRemainingPercent, 78);
      } else {
        assert.equal(decision.quota.state, 'stale');
        assert.equal(decision.quota.ageSeconds, 600);
      }
    }

    // Solo Codex with 17% + credits=0 must never be falsely blocked as quota_exhausted.
    const soloCodex = evaluateRoutingDecision({
      operation: 'create',
      role: 'review',
      channels: [codexChannel],
      quotaDevice,
      policy,
      revisions,
      nowMs: NOW_MS,
    });
    assert.equal(soloCodex.status, 'recommended', `solo codex/${freshness}`);
    assert.equal(soloCodex.agent, 'codex');
    assert.ok(soloCodex.reasons.includes('weekly_below_reserve'));
  }

  // Real Codex spendControlReached=true without individualLimit strictly blocks Codex as quota_exhausted.
  const spendExhaustedSnap = normalizeCodexQuota(
    {
      ...codexRaw,
      rateLimits: { ...codexRaw.rateLimits, spendControlReached: true },
    },
    { quotaScopeId: 'scope-codex', accountGeneration: 'gen-codex' },
    FRESH_OBS,
  )!;
  const blockedCodex = evaluateRoutingDecision({
    operation: 'create',
    role: 'debug',
    channels: [codexChannel],
    quotaDevice: {
      deviceId: 'device-local',
      status: 'ready',
      views: [toQuotaView('codex', spendExhaustedSnap, 'fresh')],
    },
    policy,
    revisions,
    nowMs: NOW_MS,
  });
  assert.equal(blockedCodex.status, 'blocked');
  assert.equal(blockedCodex.reasons[0], 'quota_exhausted');
});
