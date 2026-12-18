# @ai-pier/runtime-pi

An independent MIT-licensed AI Pier runtime for the open-source
[`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) CLI.
Requires Node ≥24.12 and an explicitly installed, stable Pi ≥1.10.0. This package
never installs, upgrades, authenticates, or modifies the user's Pi configuration.

## Loading

The built package's default export implements RuntimeExtension v1 (`pi`, `Pi`).
The host must supply a durable `context.stateDir`. Options are validated strictly:

```json
{
  "agentDir": "/home/user/.pi/agent",
  "sessionDir": "/home/user/.pi/agent/sessions",
  "executable": "/usr/local/bin/pi"
}
```

All options are optional; a missing `stateDir` is not. Native local CLI path
precedence is `agentDir` > `PI_CODING_AGENT_DIR` > `homedir()/.pi/agent`, and
`sessionDir` > `PI_CODING_AGENT_SESSION_DIR` > `<agentDir>/sessions`. Explicit CLI
arguments pin these directories when a child is launched. These native local
path conventions are not a production configuration/secret delivery channel.
The runtime does not create secret environment variables or provider overlays.

`@ai-pier/runtime-pi/cli` exports `resolvePiLaunch`, `probePiCli`, and
`validatePiVersion` for setup reuse. Probing checks the installed package name,
its `bin.pi` target and actual version; no basename-only detection. POSIX npm
bin links/direct entries and Windows npm `.cmd`/`.ps1` shims are supported without
shell evaluation. Unverifiable arbitrary wrappers or standalone binaries are
explicitly rejected rather than silently substituted.

## Native history

- Read-only JSONL v1 linear, v2 tree and v3 custom entries. No SessionManager
  migration, repair, append, or rewrite is invoked by catalog/history operations.
- The header's real `cwd` defines workspace scope; encoded directory names are
  never decoded. Same-source duplicate IDs and physical file aliases conflict.
- UUID/native IDs retain spelling. IDs outside Pier's public alphabet (including
  dots) get a deterministic `pi-<sha256>` ID. SQLite locators in `stateDir` persist
  the raw ID and exact native file; fresh instances can locate/read without list.
- LF-only framing preserves U+2028/U+2029, ignores incomplete appended tails,
  validates complete UTF-8/JSON records, and detects replacement/truncation with
  `historyRewritten`. Catalog and file/line/entry budgets fail explicitly.
- Active-parent-chain projection retains pre-compaction display history, notices,
  thinking, tools, images, usage and branch summaries. Cursor pages bind source,
  native identity, snapshot revision and leaf, capped at 20 turns. Stale cursors
  fail instead of being replayed against another branch. A live owned RPC leaf
  is authoritative; disk alone cannot prove an external TUI's unpersisted navigation.

## Writing and ownership

The write protocol is Pi's native `pi --mode rpc` stdio type/response/event JSONL.
Commands have unique IDs. Prompt ACK is admission, not completion. User
`message_end` establishes append ordering before the native entry ID is bound.
`agent_end` is not terminal: settlement waits for `agent_settled`, checks native
assistant `stopReason`, errors and `aborted`, and never retries unknown delivery.

Create confirms native `get_state` plus the real header/file (Pi may defer saving
until the first assistant). Native models use provider `native`, structured
`get_available_models`, and no declared wire API support. Text and at most four
canonical base64 images are supported (4 MiB each, 8 MiB total); arbitrary files
are not passed as argv `@file` references. Native permission modes, a generic
sandbox approval system, queue/steering, and Pier MCP injection are not claimed.

Only owned RPC turns are interruptible, with an exact turn guard and drained
settlement. Clone or `forkAt(nativeId, entryId)` switches the sole writer first,
confirms a new ID/file, and only then opens the released original. Extension
select/confirm/input/editor dialogs become questions with native matching-ID
responses, stale/timeout guards and no automatic confirmation. They are **not**
generic tool approvals; `--approve` is never added.

External sessions are always read-only. No external TUI is attached, killed,
or inferred to have exited from a missing PID. A durable ownership reservation
precedes prompt side effects. Clean EOF exit releases the adapter's writer; a
crash, timeout, or signal escalation never manufactures a clean release.

The low-level `createPiAdapter` supports cold **owned** resume only when both a
persisted clean release and a host `authorizeResume(nativeSessionRef)` proof of
exclusive access exist. This callback is an explicit authority dependency, not
an automatic process guess. The standard RuntimeExtension has no such proof
and therefore fails cold sends closed while still allowing direct lookup/read.
Unclean reservations remain blocked for explicit host recovery; no lock stealing.

`nativeSessionRef(nativeId)` is pure after construction and returns
`{ family: 'pi', storage: canonicalSessionRoot, nativeId: rawPiSessionId }` for
known mappings or legal raw IDs. It provides the identity for generic host
ownership arbitration; the package does not implement product-specific claims.
`close()` uses stdin EOF and ordered signals only against its exact child handles.

## Development

The repository's unified `scripts/build-runtime.mjs` produces independent
`dist/pi/index.js`, `cli.js`, manifest and license; default build/pack targets
include Pi. Build/setup require the sibling open-source Core checkout (or the
existing build-time `PIER_CORE_DIR` override). No runtime package publication is
performed by tests.

```sh
npm ci --ignore-scripts
npm run typecheck
npm run format:check
npm run build
node --test --test-concurrency=1 packages/pi/test/*.test.ts
```

Workspace Core contracts must be linked before source typechecking/tests, as for
other adapters. The complete regression suite is run in an isolated combined
Core/extensions workspace; runners are serial. Fixtures use spawned mock Pi
processes and actual disk JSONL, not provider credentials or a running daemon.
Real Windows execution, provider login/model calls and UI theme/device testing
remain separate integration exercises; this package adds no UI.
