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

| Runtime         | Package                    | Artifact                        | Native Client & Capabilities                                                                                                                                                                   |
| --------------- | -------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex CLI**   | `@ai-pier/runtime-codex`   | `ai-pier-runtime-codex-*.tgz`   | Codex CLI `app-server` — windowed history, lazy tool bodies, streaming deltas, `turn/steer`, models & reasoning effort, permission modes, images, native approvals, dynamic MCP                |
| **Claude Code** | `@ai-pier/runtime-claude`  | `ai-pier-runtime-claude-*.tgz`  | Anthropic Agent SDK + CLI — branch-accurate history, live process activity, stopped-session resume, models & permission modes, images, dynamic MCP                                             |
| **Agy CLI**     | `@ai-pier/runtime-agy`     | `ai-pier-runtime-agy-*.tgz`     | Antigravity CLI (`agy acp`) — native session discovery, full transcript, live streaming, continuation, creation, images, dynamic MCP                                                           |
| **Agy App**     | `@ai-pier/runtime-agy-app` | `ai-pier-runtime-agy-app-*.tgz` | Antigravity App transcript discovery + bundled Sidecar `agentapi` bridge (`./sidecar`) — live reply & creation, local image persistence + `read_file` handoff, cross-session MCP collaboration |

Also includes `@ai-pier/codex-runtime` ([packages/codex-runtime/README.md](./packages/codex-runtime/README.md)) for custom launchers that want to prepare Codex `app-server` provider arguments and child-only credentials independently.

---

## Install & Build

### Quick Install (Recommended — Zero Clone)

If you already installed `@ai-pier/cli` (`pier`), you don't need to clone or build this repository — install and register any official runtime in one command:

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

Copy the desired `dist/packages/ai-pier-runtime-*.tgz` files alongside the main repository's `install.sh` and `ai-pier-cli-*.tgz` tarball, then run `bash install.sh`. The installer registers all bundled extensions into `runtimes.json` automatically.

#### Option B: Local Build / Custom `runtimes.json`

Run `npm run build` and register or point `~/.local/state/ai-pier/runtimes.json` (or `PIER_RUNTIME_CONFIG`) to the built `dist/<runtime>/index.js` entrypoints:

```json
[
  { "module": "/abs/path/to/runtime-extensions/dist/codex/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/claude/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/agy/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/agy-app/index.js" }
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

> **Unlocking Agy App Reply & Creation**: Register the bundled `./sidecar` entrypoint as an Antigravity Sidecar (`~/.gemini/config/sidecars/ai-pier/sidecar.json` and enable it in `~/.gemini/config/config.json`) to connect live continuation, session creation, local image handoff, and cross-session MCP via `agentapi`.

Keep the same `profile` path when upgrading an extension so existing session IDs, share links, and durable operation records stay intact.

---

## Verification

Build all extensions, ensure Chromium is installed in the main repository, and run the isolated serial integration verifier:

```sh
npm run build
PIER_NATIVE_CODEX=1 PIER_NATIVE_WEB=1 node scripts/verify.mjs
```

To verify an additional external extension repository alongside this one:

```sh
node scripts/verify.mjs --extension-repo /abs/path/to/custom-extension tests/custom.test.ts
```

Run `node scripts/verify.mjs --help` for full options. See also the main repository's [Runtime Extensions Guide](https://github.com/ai-pier/pier/blob/main/docs/runtime-extensions.en.md).

---

## License

Released under the [MIT License](./LICENSE).
