# Local validation

The native Pi MVP was validated against the open-source Core contracts in an
isolated copy. No real provider authentication or model calls were required.
All runner invocations used `--test-concurrency=1`.

## Gates

- Strict TypeScript: `npm run typecheck` (configured Core path) — passed;
  covers every runtime's production sources and Pi's tests.
- Whole-repository format: `npm run format:check` — passed.
- Unified build: `npm run build` — passed, including `dist/pi/index.js` and
  the separate setup `cli.js` export.
- Independent archives: `npm run pack:runtimes` — passed; Pi archive includes
  ESM entries, MIT license, README and public-only dependency manifest.
- Pi serial suite: 51 tests passed, no failures or skips.
- Repeated adapter regression: 10 consecutive serial runs, each with 23 passing
  tests (230 total), no intermittent failures.
- Complete extension regression: `npm test` selects all 30 extension test files,
  builds the combined Core/plugin/Web workspace, then runs 213 tests:
  **207 passed, 0 failed, 6 existing native CLI opt-in tests skipped**.
- Browser regression: rich native transcript exercised light/dark styles and
  a 390px narrow viewport; existing protected image/gallery and native streaming
  browser cases also passed.
- AST/static quality: exact public dependency/contract allowlists, HTTPS public
  reference hosts, no URL credentials, unsafe type keywords, automatic project
  trust or wrong wire protocol. The tests contain no product-specific denylist,
  including encoded identifiers. Every production TypeScript file is at most
  456 lines.

## Source-order regressions

Fixtures are real subprocesses with an official-package-shaped install and
native JSONL files. They cover ACK-before-user-append ordering, continuation
past `agent_end`, authoritative `agent_settled` and stop reasons, provider failure,
abort, exact turn interruption, delayed dialogs/expiry, crash cleanup, clone/fork,
concurrent admission, native entry reconciliation and canonical image budgets.

The mock now creates new native sessions exclusively and appends ordinary
messages with `appendFileSync`, preserving Pi's deferred first-persistence rule.
Its native history is never overwritten during a normal turn. Command-log
snapshots publish by atomic rename so concurrent readers cannot observe a partial
JSON document. A regression sends 12 turns while independently scanning the
catalog, checking monotonic file size, stable physical identity, an unchanged
history prefix and complete observed-turn inventory. Native truncation detection
was not weakened or retried.

History tests cover v1/v2/v3, parent branches, compaction, custom/thinking/tools,
images/usage, stable dotted IDs and cold reads, conflicts, malformed UTF-8/JSON,
Unicode separators, partial records, bounded cursors and truncate/replace hints.

The watcher uses raw filesystem invalidations because normalized change events
can throttle rapid truncation. Tests do not hide this with polling/retries.
Existing regressions were aligned with their facts: short Unix-socket fixture
paths retain matching native storage metadata; a previous settled checklist is
not asserted inside the current active plan dock or work trace.

## Explicit limits

Windows npm shim behavior is automatically simulated; this is not a real Windows
host/provider certification. Native CLI opt-in tests require installed CLIs and
credentials and were not enabled. No general sandbox approval, steering/queue,
Pier MCP injection, proxy wire API or external-TUI writer takeover is claimed.
Cold **reads** need only persisted locators; cold **owned writes** also require
a confirmed clean release and explicit host exclusive-resume authority.

Validation staged files, caches and temporary directories only in this checkout.
No external daemon/service was contacted, no global CLI was installed, and no
package was published or Git branch pushed.
