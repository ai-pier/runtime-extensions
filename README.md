<div align="center">

# AI Pier · Runtime Extensions

**Pluggable Native Agent Runtime Adapters for [AI Pier](https://github.com/ai-pier/pier)**

_Install only the adapters you need on each device. Every device keeps native ownership of its histories, locks, models, permissions, and approvals while exposing a unified `RuntimeExtension` v1 contract to your Pier workspace._

<p>
  <strong>English</strong> &nbsp;·&nbsp; <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#supported-runtimes">Supported Runtimes</a> &nbsp;·&nbsp;
  <a href="#install--build">Install &amp; Build</a> &nbsp;·&nbsp;
  <a href="#configuration">Configuration</a> &nbsp;·&nbsp;
  <a href="#verification">Verification</a> &nbsp;·&nbsp;
  <a href="#releasing-to-npm">Releasing to npm</a> &nbsp;·&nbsp;
  <a href="https://github.com/ai-pier/pier/blob/main/docs/runtime-extensions.en.md">Extension Protocol v1</a>
</p>

</div>

---

## Core Design Principle

In **AI Pier**, runtime adapters are decoupled from the core daemon and UI:

- A **Hub** routing remote devices needs zero runtime adapters of its own.
- Each **Origin Device** loads only the local ESM adapters configured in its `runtimes.json` (`RuntimeExtension` v1 from `@ai-pier/core/runtime`).
- Native runtimes remain the single source of truth — adapters never fork transcripts or bypass native write ownership.

---

## Supported Runtimes

| Runtime         | Package                    | Artifact                        | Native Client & Capabilities                                                                                                                                                                                    |
| --------------- | -------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex CLI**   | `@ai-pier/runtime-codex`   | `ai-pier-runtime-codex-*.tgz`   | Codex CLI `app-server` — windowed history, lazy tool bodies, streaming deltas, `turn/steer`, models & reasoning effort, permission modes, images, native approvals, dynamic MCP                                 |
| **Claude Code** | `@ai-pier/runtime-claude`  | `ai-pier-runtime-claude-*.tgz`  | Anthropic Agent SDK + CLI — branch-accurate history, live process activity, stopped-session resume, models & permission modes, images, dynamic MCP                                                              |
| **Agy CLI**     | `@ai-pier/runtime-agy`     | `ai-pier-runtime-agy-*.tgz`     | Antigravity CLI (`agy acp`) — native session discovery, full transcript, live streaming, continuation, creation, native `session/fork`, permission modes (`plan` / `auto` / `full-access`), images, dynamic MCP |
| **Agy App**     | `@ai-pier/runtime-agy-app` | `ai-pier-runtime-agy-app-*.tgz` | Antigravity App transcript discovery + bundled Sidecar `agentapi` bridge (`./sidecar`) — live reply & creation, local image persistence + `read_file` handoff, cross-session MCP collaboration                  |
| **Pi CLI**      | `@ai-pier/runtime-pi`      | `ai-pier-runtime-pi-*.tgz`      | Native `pi --mode rpc`, read-only JSONL v1/v2/v3 tree history, persistent ID locators, precise settlement, owned create/send/fork and extension dialogs.                                                        |
| **ACP Agent**   | `@ai-pier/runtime-acp`     | `ai-pier-runtime-acp-*.tgz`     | Gemini CLI, OpenCode and custom stdio ACP agents — streaming replies, tools, file changes, approvals, cancellation and native session recovery                                                                  |

Also includes `@ai-pier/codex-runtime` ([packages/codex-runtime/README.md](./packages/codex-runtime/README.md)) for custom launchers that want to prepare Codex `app-server` provider arguments and child-only credentials independently.

**ZCode**: [`@ai-pier/runtime-zcode`](./packages/zcode/README.md) adds read-only native
SQLite/WAL history, complete todo plans, and official `zcode app-server` V4 commands
for the public ZCode CLI. It is included in all builds and default runtime packs.

---

## Install & Build

### Quick Install (Recommended — Zero Clone)

With `@ai-pier/cli` (`pier`) installed, you can register runtimes that use default settings in one command.

```sh
pier runtime add codex claude agy-app
pier runtime list
pier connect && pier doctor
```

### Build from Source

Requires **Node.js `>= 24.12`**. Clone the main repository ([`ai-pier/pier`](https://github.com/ai-pier/pier)) beside this repository (or set `PIER_CORE_DIR` to its path):

```sh
npm ci
npm run pack:runtimes
```

#### Option A: Offline One-Command Installer

Copy the desired `dist/packages/ai-pier-runtime-*.tgz` files alongside the main repository's `install.sh` and `ai-pier-cli-*.tgz` tarball, then run `bash install.sh`. `npm run pack:runtimes` packs the zero-option runtimes (`codex`, `claude`, `agy`, `agy-app`, `pi`) by default so the offline installer never registers an unconfigured ACP entry. To pack `@ai-pier/runtime-acp` separately, run `PIER_RUNTIME_TARGETS=acp npm run pack:runtimes` and configure it with explicit `options` in `runtimes.json` as described below.

#### Option B: Local Build / Custom `runtimes.json`

Run `npm run build` and register or point `~/.local/state/ai-pier/runtimes.json` (or `PIER_RUNTIME_CONFIG`) to the built `dist/<runtime>/index.js` entrypoints:

```json
[
  { "module": "/abs/path/to/runtime-extensions/dist/codex/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/claude/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/agy/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/agy-app/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/pi/index.js" }
]
```

Restart Pier and run `pier doctor` to verify loaded runtimes and session counts.

---

## Configuration

| Runtime   | Options (`runtimes.json`)                            | Default Profile Resolution                             |
| --------- | ---------------------------------------------------- | ------------------------------------------------------ |
| `codex`   | `profile`, `executable`, `endpoint`                  | `CODEX_HOME` → `~/.codex`                              |
| `claude`  | `profile`, `executable`                              | `PIER_CLAUDE_HOME` → `CLAUDE_CONFIG_DIR` → `~/.claude` |
| `agy`     | `profile`, `executable`                              | `PIER_AGY_HOME` → `~/.gemini/antigravity-cli`          |
| `agy-app` | `profile`, `bridgeSocket`, `sidecarId`, `executable` | `PIER_AGY_APP_HOME` → `~/.gemini/antigravity`          |
| `acp`     | `preset` or `id` + `command`                         | [Per-agent defaults](./packages/acp/README.md)         |

**ACP requires a Pier host that supports `identify(options)`.** Set `options` for each agent, for example `{"preset":"gemini"}` or `{"preset":"opencode"}`. For multiple accounts on the same preset, give each a distinct `id` and `profile`. See [ACP configuration and session recovery](./packages/acp/README.md).

> **Unlocking Agy App Reply & Creation**: Register the bundled `./sidecar` entrypoint as an Antigravity Sidecar (`~/.gemini/config/sidecars/ai-pier/sidecar.json` and enable it in `~/.gemini/config/config.json`) to connect live continuation, session creation, local image handoff, and cross-session MCP via `agentapi`.

Keep the same `profile` path when upgrading an extension so existing session IDs, share links, and durable operation records stay intact.

---

Pi requires a durable host `stateDir` and leaves external TUI sessions read-only. Cold owned resume additionally requires explicit exclusive authority, never a process guess. See [Pi Runtime](packages/pi/README.md).

## Verification

Build all extensions, ensure Chromium is installed in the main repository, and run the isolated serial integration verifier:

```sh
npm run build
npm run typecheck
npm run format:check
npm test
```

To verify an additional external extension repository alongside this one:

```sh
node scripts/verify.mjs --extension-repo /abs/path/to/custom-extension tests/custom.test.ts
```

The verifier defaults to every extension test, stages inside `.verification/`, and runs serially against public `https://registry.npmjs.org`. Use `--include-core` to additionally select Core tests. For slow or intranet environments, you can reuse the local pnpm store (with `--prefer-offline`) and optionally override the registry via `PIER_VERIFY_STORE_DIR` and `PIER_VERIFY_REGISTRY` (e.g. `PIER_VERIFY_STORE_DIR="$(pnpm store path)" node scripts/verify.mjs ...`). Run `node scripts/verify.mjs --help` for full options. See also the main repository's [Runtime Extensions Guide](https://github.com/ai-pier/pier/blob/main/docs/runtime-extensions.en.md).

---

## Releasing to npm

This repository publishes all 6 runtime adapter packages to npmjs through [`.github/workflows/release.yml`](./.github/workflows/release.yml) using **GitHub Actions OIDC Trusted Publishing** (`id-token: write` with `npm publish --provenance` Sigstore attestations) — not tied to any personal npm account.

- **Self-service for collaborators**: **Any collaborator with repository `write` permission** can release directly after merging into `main` by pushing a Git tag or running `workflow_dispatch` — **no `npm login`, no personal npm token, and no 2FA required**.
- **Automatic dist-tag routing**: Stable semver versions (e.g. `0.1.2` / `codex-v0.1.2`) publish to `latest`; prerelease versions containing `-` (e.g. `0.1.2-rc.1` / `0.1.2-beta.1`) publish to `next`.
- **Full verification & idempotent retries**: Before packing and publishing, CI checks `npm >= 11.5.1`, clones the latest `main` of `ai-pier/pier` into `../pier`, runs `npm ci`, builds all 6 runtimes, and executes `node scripts/verify.mjs` across the `codex`, `claude`, `agy`, and `acp` test suites. Each package checks `npm view` before publishing and idempotently skips versions already present on npmjs.

### Method 1: Push a Git Tag (Recommended)

The 6 runtime adapter packages maintain independent semver versions. Push a per-package tag when only specific adapters changed, or push `v<semver>` to release all 6 at the same version:

| Git Tag Pattern     | Published Package(s)                         |
| ------------------- | -------------------------------------------- |
| `codex-v<semver>`   | `@ai-pier/runtime-codex`                     |
| `claude-v<semver>`  | `@ai-pier/runtime-claude`                    |
| `agy-v<semver>`     | `@ai-pier/runtime-agy`                       |
| `agy-app-v<semver>` | `@ai-pier/runtime-agy-app`                   |
| `pi-v<semver>`      | `@ai-pier/runtime-pi`                        |
| `zcode-v<semver>`   | `@ai-pier/runtime-zcode`                     |
| `acp-v<semver>`     | `@ai-pier/runtime-acp`                       |
| `v<semver>`         | All 7 runtime adapter packages at `<semver>` |

```sh
git checkout main
git pull --ff-only
git tag codex-v<semver>
git push origin codex-v<semver>
```

### Method 2: GitHub Actions UI / `gh workflow run` (Supports `dry_run`)

Open **Actions → Release Runtime Packages to npm → Run workflow** in GitHub, or trigger via `gh workflow run`. Pass `version` **without a leading `v`**. Set `dry_run=true` to run full verification, packing, and `npm publish --dry-run` without publishing:

```sh
# Dry run first (recommended when testing packaging or adapter changes)
gh workflow run release.yml -R ai-pier/runtime-extensions -f target=codex -f version=<semver> -f dry_run=true

# Real release (target: all | codex | claude | agy | agy-app | acp)
gh workflow run release.yml -R ai-pier/runtime-extensions -f target=<all|codex|claude|agy|agy-app|acp> -f version=<semver> -f dry_run=false
```

### Critical Release Caveats

1. **Cross-repository ordering (release `ai-pier/pier` first)**: Whenever a change updates `@ai-pier/core` contracts or shared protocol types, **merge and release `ai-pier/pier` first**, then trigger the `ai-pier/runtime-extensions` release. Extension CI automatically clones `ai-pier/pier` `main` into `../pier` (`PIER_CORE_DIR=../pier`) for TypeScript compilation and `scripts/verify.mjs` verification.
2. **GitHub multi-tag push limit (> 3 tags) & concurrency queue**: Pushing **more than 3 tags in a single `git push`** suppresses GitHub Actions workflow triggers. In addition, `release.yml` defines a serial `concurrency` group (`npm-release-runtime-extensions`, `cancel-in-progress: false`), which allows at most **1 running job + 1 pending queued job** — queuing a 3rd run causes GitHub to automatically cancel the intermediate pending run. When releasing multiple independently versioned runtime packages, push or trigger **one at a time or at most 2 per batch**, and wait for the previous batch to complete before triggering the next (or use `v<semver>` / `target=all` if all 6 share one version).
3. **Bootstrapping a brand-new package name (one-time setup)**: Only when introducing a **brand-new package name that has never existed on npmjs before** does an npm organization admin need to publish the initial package once (manually or via a temporary `NPM_TOKEN` repository secret, removed afterward) and add a GitHub Actions Trusted Publisher in npmjs (**Settings → Publishing access / Trusted Publisher**): Organization `ai-pier`, Repository `runtime-extensions`, Workflow filename `release.yml`, Environment left **blank**, with both `Allow npm publish` and `Allow npm dist-tag` checked. Also verify the generated `package.json` (in `scripts/build-runtime.mjs`) contains matching `repository`, `homepage`, and `bugs` fields — otherwise `npm publish --provenance` fails with **HTTP 422**. Once bound, all future releases work permanently via passwordless OIDC for every collaborator with `write` access.

See the main repository's [Development, Testing & Automated Releases](https://github.com/ai-pier/pier/blob/main/docs/development.en.md#automated-oidc-releases-and-collaborator-publishing) guide for the full dual-repository publishing reference.

---

## Native identity and transport safety

Codex and Claude expose an exact native identity scoped to their canonical local
profile. The host's durable SessionOwnership ledger decides cross-runtime ownership;
these adapters do not infer an owner from a model name, title, or working directory.

Codex retains provider/source metadata and checks the current native server before
offering replies, models, interruption, approvals, or question submission. A
non-matching provider or an unresolved external execution context is **read-only**
with `native_context_unavailable`. History stays readable. No default-provider
resume, message resend, or substitute owner is used. An explicit anonymous/local
native configuration, or the supported credential-resolved managed launch path,
can satisfy a custom provider.

## License

Released under the [MIT License](./LICENSE).
