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
- Pi serial suite: 50 tests passed, no failures or skips.
- Complete extension regression: `npm test` selects all 30 extension test files,
  builds the combined Core/plugin/Web workspace, then runs 212 tests:
  **206 passed, 0 failed, 6 existing native CLI opt-in tests skipped**.
- Browser regression: rich native transcript exercised light/dark styles and
  a 390px narrow viewport; existing protected image/gallery and native streaming
  browser cases also passed.
- AST/static quality: no unsafe type keywords, private product literals,
  automatic project trust, wrong wire protocol or unapproved imports in Pi
  production source. Every new production TypeScript file is at most 456 lines.
  Built Pi ESM and manifest also passed the private-literal scan.

## Source-order regressions

Fixtures are real subprocesses with an official-package-shaped install and
native JSONL files. They cover ACK-before-user-append ordering, continuation
past `agent_end`, authoritative `agent_settled` and stop reasons, provider failure,
abort, exact turn interruption, delayed dialogs/expiry, crash cleanup, clone/fork,
concurrent admission, native entry reconciliation and canonical image budgets.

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
