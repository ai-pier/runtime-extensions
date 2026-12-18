# @ai-pier/runtime-zcode

Native RuntimeExtension v1 for the public [ZCode CLI](https://github.com/zai-org/ZCode).
Runtime ID: `zcode`; label: `ZCode`; provider: `native`.

Requires Node **24.12+**, with built-in `node:sqlite`. The adapter is MIT licensed;
ZCode itself is Apache-2.0. This package does not bundle, install, authenticate, or
replace the CLI. See `NOTICE` for the public protocol/schema reference.

## Configuration

```json
{
  "module": "@ai-pier/runtime-zcode",
  "options": {
    "storageDir": "/home/user/.zcode",
    "executable": "/usr/local/bin/zcode"
  }
}
```

`options.dbPath` overrides `options.storageDir`. The database resolution order is:

1. `options.dbPath`
2. `options.storageDir/cli/db/db.sqlite`
3. Official local selector `ZCODE_SESSION_DB_PATH`
4. Official local selector `ZCODE_SESSION_DB`
5. Official local selector `ZCODE_STORAGE_DIR/cli/db/db.sqlite`
6. `homedir()/.zcode/cli/db/db.sqlite`

Use explicit options in deployments. Environment selectors are compatibility with
the official local CLI, **not a business configuration, feature flag, or credential
channel**. The child receives the selected official database path so its writer
and the adapter's reader agree. No new secret or provider environment configuration
is introduced.

The stable source is the canonical database path. `nativeSessionRef(nativeId)`
returns `{ family: 'zcode', storage: canonicalDatabaseDirectory, nativeId }` without
IO. Separate database files in one directory are treated conservatively as one
storage ownership domain. No sessions or transcripts are mirrored in Pier state.

## Read-only native history

- Cold `lookup`, `locate`, `read`, history pagination, and tool-body reads query the
  selected SQLite database directly. They do not need `list()` first.
- Each logical read uses a bounded, short `BEGIN` read snapshot and always closes
  `DatabaseSync(..., { readOnly: true })`. No migrations, writes, journal-mode changes,
  checkpoints, `immutable=1`, or database copies.
- Main database and WAL file notifications are invalidation hints. A bounded debounce
  compares committed native rows, sequence and update times before emitting changes.
  Watch failures are warnings, never an empty successful scan.
- Public 3.14.3 core schema and migration ledger are validated at one boundary.
  Public 4.2.0 optional soft deletion is supported; missing required tables/columns,
  corrupt databases and unsupported migration versions fail explicitly.
- Top-level sessions exclude archived/deleted records. Child sessions remain cold
  addressable and retain parent IDs. Message/part order is native sequence, creation
  time, then ID. Text, reasoning, tool states and attachment metadata remain distinct.
- Todos become `latestPlan` **before** history windowing, including older pages.
  Known display/configuration/context entries are notices; unknown entries are
  indexed but never executed as hooks or commands.
- Heavy tool bodies are removed by the SQLite SELECT before transfer, then read
  on demand with session, turn and revision guards. Attachments expose metadata,
  not executable paths or remote URLs.
- Reads fail rather than return partial data beyond 5,000 sessions, 10,000 messages,
  50,000 parts, 5,000 entries/todos, 64 MiB, or the short snapshot time budget.

An absent database yields an empty catalog; corrupt/unsafe storage does not.
Final-component symlinks and non-regular database files are rejected. WAL read-only
access requires the platform's supported SQLite/WAL shared-memory conditions;
`readOnly` is not an assertion that SQLite never touches OS shared memory.

## Official write/control chain

Only a launcher named `zcode` (`zcode.exe`/`zcode.cjs`) passing bounded, isolated
`--version` and `doctor --json` identity checks is accepted. Supported pinned
versions: **3.14.3**, **4.2.0**. The bare unrelated registry package is not accepted;
a bare semver response is not sufficient product identity.

The child runs **`zcode app-server`**, never a substitute command and never `yolo`.
The stdio protocol is LF NDJSON `{ id, method, params? }`, with no `jsonrpc` field.
The official stdio server has no `initialize`/`clientHello` request: handshake is
`runtime/capabilities`, followed by wire-3 conversation subscription and
protocol-version-1 snapshots. Physical fragments are bounded and CRC-verified.

- V4 `createSession` uses explicit `config.mode: build`.
- V4 `sendText` waits for the exact `sourceCommandId` turn's authoritative terminal
  snapshot/event, not merely `accepted`/`duplicate` ACK.
- `resolveInteraction` preserves accept, decline and structured question answers.
  Sensitive secret-entry dialogs must be answered in the native client.
- `forkAssistant` uses the latest stable assistant row with revision/log-epoch CAS
  and verifies the official child's `marker.forkNotice` parent lineage. The public
  marker's `parentRowId` is a zero placeholder; exact target authorization belongs
  to the native CAS command, not an invented marker field.
- `stop` requires the exact native active turn and foreground execution guard.
- Missing executable leaves history readable; writes fail `executable_unavailable`.
  Protocol failure/exit fails pending operations and never replays a command.

No proxy `supportedWireApis`, image upload, model switching, queue/steer delivery,
or Pier MCP capabilities are claimed in Phase 1. External active owners are never
SQL-controlled; official server guards remain authoritative. `close()` only tears
down this adapter's own child, timers, subscriptions, and file watchers.

## Verification

Synthetic tests use the complete public 3.14.3 DDL and a 4.2.0 soft-delete variant,
real WAL connections plus a simultaneous worker commit, and an actual mock stdio
subprocess. Tests cover cold instances, snapshot consistency/no DB mutation,
ordering, full plans across paging, large bodies, schema errors, identity,
command ACK/terminal correlation, control, interactions, fork and abnormal exit.
They do not certify a logged-in live CLI/provider or macOS/Windows behavior.

Repository integration: `scripts/build.mjs` includes `zcode` in build/default pack
targets and delegates to `scripts/build-runtime.mjs`. Published exports are `.` and
`./cli` (pure version/identity validators plus the bounded executable detector).
All test runners must use `--test-concurrency=1`.
