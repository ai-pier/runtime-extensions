# Phase 1 quota capabilities

Runtime quota uses the generic Core contract. An adapter is scoped to its configured
profile; it returns a local observation, not an authenticated device identity.
The daemon alone wraps, persists and authorizes account targets.

## Codex

- Active: official `account/rateLimits/read` with
  `excludeResetCreditDetails: true`, after native provider and subscription checks.
  It never calls the proxy-to-native `readRpcFor` path.
- Passive: official `account/rateLimits/updated` on the verified native connection.
  Sparse events retain same-generation metadata; account change/disconnect
  invalidates the local baseline.
- Windows use actual `windowDurationMins`, not fixed primary/secondary durations.
  Credits and spend amounts retain decimal strings. An all-null `codex` placeholder
  is not a native quota observation.
- History projection accepts only top-level session metadata and token-count
  events. Generation evidence comes from an explicit trusted header-index map;
  raw rollout fields cannot self-attest account generation. The most recent
  provider header applies to each event, and history never compensates an active
  failure or overwrites a newer observation.

## Agy CLI and App

The CLI uses only official `agy usage --json`, with explicit profile arguments,
bounded output, timeout and cancellation. The zero-turn wrapper and finite `[0,1]`
remaining fractions are validated. Weekly and five-hour durations use the official
window values; unknown durations stay absent. Missing reset times stay absent.

Group labels are preserved. Exact model membership is accepted only when supplied
by a verified vendor mapping; a descriptive group name alone is not a model alias.
Existing sessions without host/source provenance remain unknown, even if a current
CLI profile has a quota observation.

**Agy App is a separate surface and remains `active: unsupported`.** Its read result
is `unavailable/unsupported`; it cannot borrow the CLI's account, scope or windows.

## Claude Code

Formal `rate_limit_event` frames are intercepted separately from text progress.
They require matching session/provider/profile generation and official subscription
classification. Concurrent projects cannot share a pending classification or
overwrite each other's source provenance.

The supported SDK initialization lifecycle reads `accountInfo()` without yielding a
user prompt or persisting a session. Only `apiProvider` and `subscriptionType`
categories are projected; email, organization and credential fields are discarded.
It is account classification, not a quota query.

The installed formal event declaration does not establish numeric `utilization`
or `resetsAt` units. Phase 1 therefore displays actual allowed/warning/rejected
status with an unknown metric and no guessed reset. It does not call experimental
`get_usage` or interpret assistant text/usage reports as account quota.

## Scope and verification boundaries

Scope/generation comes from the host's explicit persistent profile binding and
official identity evidence where available. Missing or changed evidence prevents
session association; old history is not attached to the current login. A provider
extension owns its own quota scope independently of the runtime's native account.
Operators must explicitly rebind a profile when the vendor cannot provide a safe,
non-sensitive account-generation signal. No token/key hash or personal identifier
is used as a public scope ID.

Native/remote live-account validation requires independently authorized, isolated
profiles. Unit and HTTP/browser regressions use synthetic fixtures; they do not
send model turns, inspect credentials or query private service endpoints.

A native session receives an account target only when its durable launch record
contains the same verified scope/generation as the current observation. An old
`native` row, an external session's provider header, or a successful current account
query is not enough. SQLite and Postgres persist the optional launch scope atomically
with provider choice; producers await that write before reporting success.
