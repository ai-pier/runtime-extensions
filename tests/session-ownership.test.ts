import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  PierError,
  type Adapter,
  type NativeSessionRef,
  type SessionOwnershipCommit,
  type SessionOwnershipState,
  type SessionOwnershipStore,
  type StoredSessionClaim,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createClaudeAdapter } from '../packages/claude/src/index.ts';
import { createCodexAdapter } from '../packages/codex/src/index.ts';

/** A test-only ledger; production hosts must inject their durable store. */
class FixtureLedger implements SessionOwnershipStore {
  private claims: StoredSessionClaim[] = [];
  private generation = 0;
  private state: SessionOwnershipState = { reservations: [], coverage: [], known: [] };
  async load() {
    return this.claims;
  }
  async loadState() {
    return this.state;
  }
  async loadSnapshot() {
    return structuredClone({ claims: this.claims, state: this.state, generation: this.generation });
  }
  async commit(input: SessionOwnershipCommit) {
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== this.generation)
      throw new PierError('ownership_changed', 'Concurrent test ownership commit.', 409);
    const claims = this.claims.filter(
      (claim) =>
        !input.releases.some(
          (release) =>
            release.key === claim.key &&
            release.owner.source === claim.owner.source &&
            release.owner.nativeId === claim.owner.nativeId,
        ),
    );
    for (const upsert of input.upserts) {
      const previous = claims.find((claim) => claim.key === upsert.key);
      if (
        previous &&
        (previous.owner.source !== upsert.owner.source ||
          previous.owner.nativeId !== upsert.owner.nativeId)
      )
        throw new PierError('ownership_conflict', 'Competing test owner.', 409);
      const index = claims.findIndex((claim) => claim.key === upsert.key);
      if (index < 0) claims.push(upsert);
      else claims[index] = upsert;
    }
    this.claims = claims;
    this.state = {
      reservations: input.reservations ?? this.state.reservations,
      coverage: input.coverage ?? this.state.coverage,
      known: input.known ?? this.state.known,
      conflicts: input.conflicts ?? this.state.conflicts,
    };
    this.generation++;
  }
  async close() {}
}

function record(nativeId: string, cwd: string) {
  return { nativeId, cwd, title: nativeId, updatedAt: new Date(0).toISOString() };
}
function fixtureAdapter(agent: string, cwd: string, nativeId: string): Adapter {
  return {
    agent,
    async list() {
      return [record(nativeId, cwd)];
    },
    async locate() {
      return record(nativeId, cwd);
    },
    async lookup() {
      return record(nativeId, cwd);
    },
    async read() {
      return { session: record(nativeId, cwd), messages: [], access: { mode: 'reply' } };
    },
    async send() {
      return { nativeId };
    },
  };
}

for (const family of ['codex', 'claude'] as const) {
  test(`${family} refs canonicalize a newly materialized profile under a symlinked parent`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pier-late-native-ref-'));
    const linked = root + '-link';
    await symlink(root, linked);
    const profile = join(linked, 'new-profile');
    const native =
      family === 'codex' ? createCodexAdapter({ home: profile }) : createClaudeAdapter({ profile });
    try {
      const beforeCreate = await native.nativeSessionRef!('native-one');
      assert.deepEqual(beforeCreate, {
        family,
        storage: join(await realpath(root), 'new-profile'),
        nativeId: 'native-one',
      });
      await mkdir(profile);
      assert.deepEqual(await native.nativeSessionRef!('native-one'), {
        family,
        storage: await realpath(profile),
        nativeId: 'native-one',
      });
      assert.deepEqual(beforeCreate, await native.nativeSessionRef!('native-one'));
    } finally {
      await native.close?.();
      await rm(linked);
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`${family} canonical native ref is pure local identity, including a symlinked profile`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pier-native-ref-'));
    const linked = root + '-link';
    await symlink(root, linked);
    let requests = 0;
    const native =
      family === 'codex'
        ? createCodexAdapter({
            home: linked,
            rpc: {
              async request() {
                requests++;
                throw new Error('Identity lookup must not call RPC.');
              },
            },
          })
        : createClaudeAdapter({ profile: linked });
    try {
      assert.deepEqual(await native.nativeSessionRef!('native-one'), {
        family,
        storage: await realpath(root),
        nativeId: 'native-one',
      });
      assert.equal(requests, 0);
    } finally {
      await native.close?.();
      await rm(linked);
      await rm(root, { recursive: true, force: true });
    }
  });

  test(`${family} exact claimant hides only its alias and blocks direct native reads/sends`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'pier-native-owner-'));
    const runtime =
      family === 'codex'
        ? createCodexAdapter({ home: root })
        : createClaudeAdapter({ profile: root });
    let sends = 0;
    const native: Adapter = {
      ...fixtureAdapter(family, root, 'native-one'),
      nativeSessionRef: runtime.nativeSessionRef,
      async list() {
        return [record('native-one', root), record('healthy-two', root)];
      },
      async locate(nativeId) {
        return record(nativeId, root);
      },
      async lookup(nativeId) {
        return record(nativeId, root);
      },
      async send(nativeId) {
        sends++;
        return { nativeId };
      },
    };
    const ref: NativeSessionRef = await native.nativeSessionRef!('native-one');
    const host: Adapter = {
      ...fixtureAdapter('external-host', root, 'host-one'),
      async externalSessionOwnership() {
        return {
          revision: 'one',
          claims: [{ ref, ownerNativeId: 'host-one', evidenceVersion: 'one' }],
          reservations: [],
          coverage: [{ scope: { family, storage: ref.storage }, state: 'complete' }],
        };
      },
    };
    const ledger = new FixtureLedger();
    const bindings = [
      { adapter: native, source: root },
      { adapter: host, source: root + '/host' },
    ];
    const service = new PierService(bindings, () => true, { ownership: ledger });
    const nativePrefix = service.sourceAgents.find((source) => source.agent === family)!.prefix;
    const hostPrefix = service.sourceAgents.find(
      (source) => source.agent === 'external-host',
    )!.prefix;
    const id = nativePrefix + '.native-one';
    try {
      // Direct-ID operation is protected before any prior list/open.
      const denied = (error: unknown) =>
        error instanceof PierError &&
        error.code === 'session_owned_elsewhere' &&
        error.status === 409;
      await assert.rejects(service.read(id), denied);
      await assert.rejects(service.prepareSend(id, 'must not send'), denied);
      const list = await service.localList();
      assert.deepEqual(
        list.sessions.map((session) => session.id).sort(),
        [hostPrefix + '.host-one', nativePrefix + '.healthy-two'].sort(),
      );
      assert.equal(sends, 0);
      // Disabled/unregistered claimant does not transfer its claim to native transport.
      const fresh = new PierService([bindings[0]], () => true, { ownership: ledger });
      await assert.rejects(fresh.read(id), denied);
      await assert.rejects(fresh.prepareSend(id, 'must not send after disable'), denied);
      assert.equal(sends, 0);
    } finally {
      await runtime.close?.();
      await rm(root, { recursive: true, force: true });
    }
  });
}
