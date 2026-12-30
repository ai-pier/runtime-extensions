import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAgyAdapter } from '../src/index.ts';
import { probePresenceLocksWithPerl } from '../src/darwin-presence.ts';
import {
  createPresenceSnapshotStore,
  PRESENCE_SNAPSHOT_TTL_MS,
  resetPresenceSnapshotStore,
} from '../src/presence-snapshot.ts';
import { seedSummaryDb } from './cli-fixture.ts';

interface PresenceDiagEvent {
  stage: string;
  event: string;
  candidateCount?: number;
  heldCount?: number;
  durationMs?: number;
}

function subscribePresenceDiagnostics(): {
  events: PresenceDiagEvent[];
  stop: () => void;
} {
  const events: PresenceDiagEvent[] = [];
  const obs = channel('ai-pier.agy.observation');
  const onMsg = (msg: unknown) => {
    if (
      msg &&
      typeof msg === 'object' &&
      (msg as Record<string, unknown>).stage === 'presence-lock'
    ) {
      events.push(msg as PresenceDiagEvent);
    }
  };
  obs.subscribe(onMsg);
  return {
    events,
    stop: () => obs.unsubscribe(onMsg),
  };
}

function build716Sessions(work: string) {
  return Array.from({ length: 716 }, (_, i) => ({
    id: `sess-${String(i).padStart(4, '0')}`,
    cwd: work,
    title: `Session ${i}`,
    updatedAt: '2026-12-30T01:00:00Z',
  }));
}

async function seedTranscript(profile: string, nativeId: string): Promise<void> {
  const dir = join(profile, 'brain', nativeId, '.system_generated', 'logs');
  await mkdir(dir, { recursive: true });
  const row = JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-12-30T01:00:00Z',
    content: 'hello',
  });
  await writeFile(join(dir, 'transcript_full.jsonl'), `${row}\n`);
}

test('716-session load: empty presence dir produces 0 probes under 2x list + 30x concurrent reads', async (t) => {
  resetPresenceSnapshotStore();
  t.after(() => resetPresenceSnapshotStore());

  const profile = await mkdtemp(join(tmpdir(), 'agy-load-empty-'));
  const work = join(profile, 'work');
  await mkdir(work, { recursive: true });
  await mkdir(join(profile, 'presence'), { recursive: true });
  t.after(() => rm(profile, { recursive: true, force: true }));

  const sessions = build716Sessions(work);
  seedSummaryDb(profile, sessions);
  await Promise.all(sessions.slice(0, 30).map((s) => seedTranscript(profile, s.id)));

  const diag = subscribePresenceDiagnostics();
  t.after(() => diag.stop());

  const adapter = createAgyAdapter({ profile, watchFiles: false });
  t.after(() => adapter.close?.());

  await Promise.all([
    adapter.list(),
    adapter.list(),
    ...sessions.slice(0, 30).map((s) => adapter.read(s.id)),
  ]);

  const probes = diag.events.filter((e) => e.event === 'probe');
  assert.equal(probes.length, 0, 'empty presence directory must perform 0 probes');
});

test('716-session load: 20 and 352 candidates coalesce cold burst to <=1 probe and 2 TTL waves to <=2 probes', async (t) => {
  for (const candidateCount of [20, 352]) {
    resetPresenceSnapshotStore();

    const profile = await mkdtemp(join(tmpdir(), `agy-load-${candidateCount}-`));
    const work = join(profile, 'work');
    const presenceDir = join(profile, 'presence');
    await mkdir(work, { recursive: true });
    await mkdir(presenceDir, { recursive: true });
    t.after(() => rm(profile, { recursive: true, force: true }));

    const sessions = build716Sessions(work);
    seedSummaryDb(profile, sessions);
    await Promise.all(sessions.slice(0, 30).map((s) => seedTranscript(profile, s.id)));
    await Promise.all(
      sessions
        .slice(0, candidateCount)
        .map((s) => writeFile(join(presenceDir, `${s.id}.lock`), '')),
    );

    const diag = subscribePresenceDiagnostics();
    const adapter = createAgyAdapter({ profile, watchFiles: false });
    try {
      // Wave 1: 2x list(716) + 30x concurrent read.
      await Promise.all([
        adapter.list(),
        adapter.list(),
        ...sessions.slice(0, 30).map((s) => adapter.read(s.id)),
      ]);
      const wave1Probes = diag.events.filter((e) => e.event === 'probe');
      assert.ok(
        wave1Probes.length <= 1,
        `expected <=1 probe for ${candidateCount} candidates in burst, got ${wave1Probes.length}`,
      );
      if (wave1Probes.length === 1) {
        assert.equal(wave1Probes[0].candidateCount, candidateCount);
      }

      // Idle period with no requests: 0 probes.
      const beforeIdle = diag.events.filter((e) => e.event === 'probe').length;
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(diag.events.filter((e) => e.event === 'probe').length, beforeIdle);

      // Wave 2 after TTL expiration (>1500ms): at most 2 probes total.
      await new Promise((r) => setTimeout(r, PRESENCE_SNAPSHOT_TTL_MS + 100));
      await Promise.all([adapter.list(), ...sessions.slice(0, 10).map((s) => adapter.read(s.id))]);
      const totalProbes = diag.events.filter((e) => e.event === 'probe');
      assert.ok(
        totalProbes.length <= 2,
        `expected <=2 probes across 2 TTL waves for ${candidateCount} candidates, got ${totalProbes.length}`,
      );
    } finally {
      diag.stop();
      await adapter.close?.();
      resetPresenceSnapshotStore();
    }
  }
});

test('15s dispersed load with real Perl probe: <=10 probes, 0 duplicate within TTL, <=200 IDs for 20 candidates, no 256+96 split for 352', async (t) => {
  for (const candidateCount of [20, 352]) {
    const profile = await mkdtemp(join(tmpdir(), `agy-15s-${candidateCount}-`));
    const presenceDir = join(profile, 'presence');
    await mkdir(presenceDir, { recursive: true });
    t.after(() => rm(profile, { recursive: true, force: true }));

    const all716 = Array.from({ length: 716 }, (_, i) => `sess-${String(i).padStart(4, '0')}`);
    await Promise.all(
      all716.slice(0, candidateCount).map((id) => writeFile(join(presenceDir, `${id}.lock`), '')),
    );

    let virtualClockMs = 0;
    let perlProbeCalls = 0;
    let totalIdsSentToPerl = 0;
    const perCallBatchSizes: number[] = [];

    const store = createPresenceSnapshotStore({
      now: () => virtualClockMs,
      probeCandidates: async (prof, candidates, signal) => {
        perlProbeCalls += 1;
        totalIdsSentToPerl += candidates.length;
        perCallBatchSizes.push(candidates.length);
        return probePresenceLocksWithPerl(join(prof, 'presence'), candidates, { signal });
      },
    });

    // Simulate 15 seconds of dispersed traffic: every 250ms issue a list(716) + 3 reads.
    for (let tick = 0; tick < 15_000; tick += 250) {
      virtualClockMs = tick;
      await Promise.all([
        store.query(profile, all716),
        store.query(profile, [all716[0]]),
        store.query(profile, [all716[1]]),
        store.query(profile, [all716[candidateCount - 1]]),
      ]);
    }

    const maxExpectedProbes = Math.ceil(15_000 / PRESENCE_SNAPSHOT_TTL_MS);
    assert.equal(maxExpectedProbes, 10);
    assert.ok(
      perlProbeCalls <= maxExpectedProbes,
      `expected <=${maxExpectedProbes} Perl probes in 15s, got ${perlProbeCalls}`,
    );
    assert.ok(
      perCallBatchSizes.every((size) => size === candidateCount),
      `every probe must send all ${candidateCount} candidates in one batch without 256+96 or 204 tail splits`,
    );
    if (candidateCount === 20) {
      assert.ok(
        totalIdsSentToPerl <= 200,
        `expected <=200 cumulative IDs sent to Perl for 20 candidates, got ${totalIdsSentToPerl}`,
      );
    }
    store.clear();
  }
});
