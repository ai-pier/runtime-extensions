<div align="center">

# AI Pier · Runtime Extensions

**[AI Pier](https://github.com/ai-pier/pier/blob/main/README.zh-CN.md) 的可插拔原生 Agent 运行时扩展集合**

_按设备按需安装运行时适配器。每台设备保留原生会话历史、写锁、模型目录、权限模式与审批的完整所有权，同时通过统一的 `RuntimeExtension` v1 契约接入 Pier 工作区与多设备指挥底座。_

<p>
  <a href="./README.md">English</a> &nbsp;·&nbsp; <strong>简体中文</strong>
</p>

<p>
  <a href="#支持的运行时">支持的运行时</a> &nbsp;·&nbsp;
  <a href="#安装与构建">安装与构建</a> &nbsp;·&nbsp;
  <a href="#配置说明">配置说明</a> &nbsp;·&nbsp;
  <a href="#联调验证">联调验证</a> &nbsp;·&nbsp;
  <a href="#免密发布与协作者自助发包">发布指南</a> &nbsp;·&nbsp;
  <a href="https://github.com/ai-pier/pier/blob/main/docs/runtime-extensions.md">运行时扩展协议 v1</a>
</p>

</div>

---

## 核心设计原则

在 **AI Pier** 中，运行时适配器与核心服务、前端界面彻底解耦：

- **汇总中心（Hub）**若仅聚合其他设备，本机无需安装任何运行时适配器。
- 每台**源设备（Node）**仅加载本机 `runtimes.json` 中显式声明的 ESM 模块（实现 `@ai-pier/core/runtime` 的 `RuntimeExtension` v1）。
- 原生运行时始终是唯一事实来源——适配器不拷贝历史、不绕过原生写入归属校验。

---

## 支持的运行时

| 运行时          | npm 包名                   | 构建产物                        | 原生客户端与核心能力                                                                                                                                       |
| --------------- | -------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex CLI**   | `@ai-pier/runtime-codex`   | `ai-pier-runtime-codex-*.tgz`   | Codex CLI `app-server` — 分页历史、按需工具详情、流式增量、`turn/steer`、模型与思考深度、权限模式、图片、原生审批、动态 MCP                                |
| **Claude Code** | `@ai-pier/runtime-claude`  | `ai-pier-runtime-claude-*.tgz`  | Anthropic Agent SDK + CLI — 分支历史、实时进程状态、停机原位续聊、模型与权限模式、图片、动态 MCP                                                           |
| **Agy CLI**     | `@ai-pier/runtime-agy`     | `ai-pier-runtime-agy-*.tgz`     | Antigravity CLI（`agy acp`）— 原生会话发现、完整记录、实时流、续聊、新建、原生 `session/fork`、权限模式（`plan` / `auto` / `full-access`）、图片、动态 MCP |
| **Agy App**     | `@ai-pier/runtime-agy-app` | `ai-pier-runtime-agy-app-*.tgz` | Antigravity App 会话发现 + 内置 Sidecar `agentapi` 桥接（`./sidecar`）— 实时续聊与新建、图片落盘 + `read_file` 传图指引、跨会话 MCP 协作                   |
| **Pi CLI**      | `@ai-pier/runtime-pi`      | `ai-pier-runtime-pi-*.tgz`      | 原生 `pi --mode rpc`、只读 JSONL v1/v2/v3 树历史、持久 ID locator、精确 settled 终态、owned 会话新建/续聊/fork 与扩展问答。                                |
| **ACP Agent**   | `@ai-pier/runtime-acp`     | `ai-pier-runtime-acp-*.tgz`     | Gemini CLI、OpenCode 及自定义 stdio ACP Agent，按原生能力提供流式回复、工具与文件变更、审批、中断、历史和续聊                                              |

仓库同时提供独立工具包 `@ai-pier/codex-runtime`（[packages/codex-runtime/README.md](./packages/codex-runtime/README.md)），供已有自建启动器的宿主准备 Codex `app-server` 参数与仅子进程可见的凭据环境。

---

## 安装与构建

新增 **ZCode**：[`@ai-pier/runtime-zcode`](./packages/zcode/README.md) 面向公开开源
ZCode CLI，提供原生 SQLite/WAL 只读历史、完整 todo 计划和官方 `zcode app-server`
V4 写入/控制链，已纳入统一构建与默认 Runtime 打包目标。

### 快速安装（推荐 · 零 Clone 开箱即用）

如已安装 `@ai-pier/cli`（`pier`），可直接注册使用默认配置的运行时。

```sh
pier runtime add codex claude agy-app
pier runtime list
pier connect && pier doctor
```

### 从源码构建

需要 **Node.js `>= 24.12`**。将主仓库（[`ai-pier/pier`](https://github.com/ai-pier/pier)）检出至同级目录（若目录名不同，请设置 `PIER_CORE_DIR` 指向主仓库路径）：

```sh
npm ci
npm run pack:runtimes
```

#### 方式一：配合离线一键安装脚本

将生成的 `dist/packages/ai-pier-runtime-*.tgz` 与主仓库的 `install.sh`、`ai-pier-cli-*.tgz` 放进目标机器同一目录，执行 `bash install.sh` 即可自动注册。`npm run pack:runtimes` 默认只打包无需 `options` 的 5 个运行时（`codex`、`claude`、`agy`、`agy-app`、`pi`），避免离线安装脚本注册出无参数的 ACP 条目；如需单独打包 `@ai-pier/runtime-acp`，请执行 `PIER_RUNTIME_TARGETS=acp npm run pack:runtimes` 并按下文在 `runtimes.json` 中显式配置 `options`。

#### 方式二：本地构建 / 自定义 `runtimes.json`

执行 `npm run build` 后，在 `~/.local/state/ai-pier/runtimes.json`（或 `PIER_RUNTIME_CONFIG` 指定路径）填入绝对路径：

```json
[
  { "module": "/abs/path/to/runtime-extensions/dist/codex/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/claude/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/agy/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/agy-app/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/pi/index.js" }
]
```

重启 Pier 后运行 `pier doctor` 即可确认已加载的运行时与会话数。

---

## 配置说明

| 运行时    | `runtimes.json` 参数                                 | 默认配置目录查找顺序                                   |
| --------- | ---------------------------------------------------- | ------------------------------------------------------ |
| `codex`   | `profile`、`executable`、`endpoint`                  | `CODEX_HOME` → `~/.codex`                              |
| `claude`  | `profile`、`executable`                              | `PIER_CLAUDE_HOME` → `CLAUDE_CONFIG_DIR` → `~/.claude` |
| `agy`     | `profile`、`executable`                              | `PIER_AGY_HOME` → `~/.gemini/antigravity-cli`          |
| `agy-app` | `profile`、`bridgeSocket`、`sidecarId`、`executable` | `PIER_AGY_APP_HOME` → `~/.gemini/antigravity`          |
| `acp`     | `preset` 或 `id` + `command`                         | [按预置或自定义配置解析](./packages/acp/README.md)     |

**ACP 需要支持 `identify(options)` 的 Pier 宿主。** 为每个 Agent 单独配置 `options`，例如 `{"preset":"gemini"}` 或 `{"preset":"opencode"}`。同一预置挂载多个账号时，分别设置不同的 `id` 和 `profile`。详见 [ACP 配置与会话恢复](./packages/acp/README.md)。

> **解锁 Agy App 续聊与新建**：将内置 `./sidecar` 入口配置为 Antigravity Sidecar（写入 `~/.gemini/config/sidecars/ai-pier/sidecar.json` 并在 `~/.gemini/config/config.json` 启用），即可通过 `agentapi` 解锁实时续聊、新建会话、本机图片持久化落盘传递与跨会话 MCP 协作。

升级扩展时保持原 `profile` 路径不变，即可无损沿用已有会话 ID、单会话分享链接与投递账本记录。

---

Pi 需要宿主提供持久 `stateDir`；外部 TUI 保持只读。冷启动写入还需要明确的独占授权，不猜测进程归属。配置与安全边界见 [Pi Runtime](packages/pi/README.md)。

## 联调验证

构建全部扩展并在主仓库安装 Chromium 后，运行串行隔离联调验证脚本：

```sh
npm run build
npm run typecheck
npm run format:check
npm test
```

如需联合验证额外的自定义扩展仓库，可显式传入其绝对路径：

```sh
node scripts/verify.mjs --extension-repo /abs/path/to/custom-extension tests/custom.test.ts
```

验证脚本默认串行运行全部扩展测试，隔离目录位于 `.verification/`，默认走公网 `https://registry.npmjs.org`；使用 `--include-core` 可额外选择 Core 测试。在慢网或内网开发机本地验证时，可通过 `PIER_VERIFY_STORE_DIR` 复用本机 pnpm store（自动开启 `--prefer-offline` 零下载复用），按需再配 `PIER_VERIFY_REGISTRY` 指定镜像源（例如 `PIER_VERIFY_STORE_DIR="$(pnpm store path)" node scripts/verify.mjs ...`）。执行 `node scripts/verify.mjs --help` 查看完整参数。完整扩展协议规范见主仓库 [安装与编写运行时扩展](https://github.com/ai-pier/pier/blob/main/docs/runtime-extensions.md)。

---

## 免密发布与协作者自助发包

本仓库通过 [`.github/workflows/release.yml`](./.github/workflows/release.yml) 基于 npmjs **GitHub Actions OIDC Trusted Publishing**（启用 `id-token: write` 与 `npm publish --provenance` Sigstore 溯源签名）自动发布全部 6 个运行时扩展包，不绑定任何个人 npm 账号。

- **协作者自助发布**：**任何拥有本仓库 `write` 权限的协作者**，在改动合入 `main` 后均可直接通过推送 Git Tag 或 GitHub Actions `workflow_dispatch` 完成发包——**无需 `npm login`、无需个人 npm Token、无需 2FA**。
- **自动 dist-tag 分流**：正式语义化版本（如 `0.1.2` / `codex-v0.1.2`）自动发布到 `latest`；包含 `-` 的预发布版本（如 `0.1.2-rc.1` / `0.1.2-beta.1`）自动发布到 `next`。
- **完整门禁与幂等跳过**：打包与发布前，CI 会自动核验 `npm >= 11.5.1`，检出 `ai-pier/pier` 最新 `main` 至 `../pier`，执行 `npm ci`、全部 6 个运行时编译以及 `node scripts/verify.mjs`（覆盖 `codex`、`claude`、`agy`、`acp` 测试集）。逐包发布前通过 `npm view` 检测版本是否已存在，已发布的版本自动幂等跳过，可安全重跑。

### 方式一：推送 Git Tag 自动发布（推荐）

6 个运行时扩展包各自维护独立版本号。推荐按实际改动推送对应单包 tag，也支持推送 `v<semver>` 以同一版本号发布全部 6 个包：

| 触发 Tag 格式       | 发布目标包                                  |
| ------------------- | ------------------------------------------- |
| `codex-v<semver>`   | `@ai-pier/runtime-codex`                    |
| `claude-v<semver>`  | `@ai-pier/runtime-claude`                   |
| `agy-v<semver>`     | `@ai-pier/runtime-agy`                      |
| `agy-app-v<semver>` | `@ai-pier/runtime-agy-app`                  |
| `pi-v<semver>`      | `@ai-pier/runtime-pi`                       |
| `zcode-v<semver>`   | `@ai-pier/runtime-zcode`                    |
| `acp-v<semver>`     | `@ai-pier/runtime-acp`                      |
| `v<semver>`         | 同时以 `<semver>` 发布全部 7 个运行时扩展包 |

```sh
git checkout main
git pull --ff-only
git tag codex-v<semver>
git push origin codex-v<semver>
```

### 方式二：GitHub Actions 页面 / `gh workflow run` 手动触发（支持 `dry_run` 演练）

在 GitHub 仓库的 **Actions → Release Runtime Packages to npm → Run workflow** 点击触发，或直接使用 `gh workflow run`。注意 `version` 参数**不带前缀 `v`**；设 `dry_run=true` 可先完整演练校验、打包与 `npm publish --dry-run` 而不真正发布：

```sh
# 1. 先演练单包或全量 dry-run（不会真正发布）
gh workflow run release.yml -R ai-pier/runtime-extensions -f target=codex -f version=<semver> -f dry_run=true

# 2. 正式发布（target 可选：all | codex | claude | agy | agy-app | acp）
gh workflow run release.yml -R ai-pier/runtime-extensions -f target=<all|codex|claude|agy|agy-app|acp> -f version=<semver> -f dry_run=false
```

### 发布关键注意事项

1. **双仓联动发布顺序（先主仓，后扩展仓）**：涉及 `@ai-pier/core` 契约或共享协议变更时，**必须先合入并发布主仓 `ai-pier/pier`**，再触发本仓发布。本仓 CI 会自动检出 `ai-pier/pier` 最新 `main` 至 `../pier`（`PIER_CORE_DIR=../pier`）执行类型检查与 `scripts/verify.mjs` 联调。
2. **GitHub 多 Tag 推送限制（> 3 个）与并发队列**：单次 `git push` 超过 **3 个 tag** 时，GitHub 会直接抑制 Actions workflow 触发；同时 `release.yml` 配置了串行 `concurrency` 队列（`npm-release-runtime-extensions`，`cancel-in-progress: false`），最多保留 **1 个运行中 + 1 个排队中** 的任务，连续塞入第 3 个及以上任务时中间排队的任务会被自动取消。多包独立版本发布时，请**逐个或每次最多 2 个**触发，等上一批完成后再继续（若 6 个包统一同一版本号，可直接推一个 `v<semver>` 或使用 `target=all`）。
3. **全新包名首次发布（Bootstrap）**：仅当本仓新增一个**从未在 npmjs 上存在过的全新包名**时，才需要 npm 组织管理员完成一次首次建包（本地首次发布或临时配置 `NPM_TOKEN` Secret 跑通后立即移除），并在 npmjs 该包的 **Settings → Publishing access / Trusted Publisher** 页面绑定 GitHub Actions Trusted Publisher：Organization 填 `ai-pier`，Repository 填 `runtime-extensions`，Workflow filename 填 `release.yml`，Environment 留空，勾选 `Allow npm publish` 与 `Allow npm dist-tag`；同时确认 `scripts/build-runtime.mjs` 生成的 `package.json` 包含正确的 `repository`、`homepage` 与 `bugs` 字段（否则 `--provenance` 会报 **HTTP 422**）。完成一次绑定后，后续全部版本均可由任意拥有 `write` 权限的协作者永久免密 OIDC 发包。

双仓完整发布参考另见主仓[开发、测试与免密发布](https://github.com/ai-pier/pier/blob/main/docs/development.md#免密发布与协作者自助发包)。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
