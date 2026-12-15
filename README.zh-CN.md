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

| 运行时          | npm 包名                   | 构建产物                        | 原生客户端与核心能力                                                                                                                     |
| --------------- | -------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex CLI**   | `@ai-pier/runtime-codex`   | `ai-pier-runtime-codex-*.tgz`   | Codex CLI `app-server` — 分页历史、按需工具详情、流式增量、`turn/steer`、模型与思考深度、权限模式、图片、原生审批、动态 MCP              |
| **Claude Code** | `@ai-pier/runtime-claude`  | `ai-pier-runtime-claude-*.tgz`  | Anthropic Agent SDK + CLI — 分支历史、实时进程状态、停机原位续聊、模型与权限模式、图片、动态 MCP                                         |
| **Agy CLI**     | `@ai-pier/runtime-agy`     | `ai-pier-runtime-agy-*.tgz`     | Antigravity CLI（`agy acp`）— 原生会话发现、完整记录、实时流、续聊、新建、图片、动态 MCP                                                 |
| **Agy App**     | `@ai-pier/runtime-agy-app` | `ai-pier-runtime-agy-app-*.tgz` | Antigravity App 会话发现 + 内置 Sidecar `agentapi` 桥接（`./sidecar`）— 实时续聊与新建、图片落盘 + `read_file` 传图指引、跨会话 MCP 协作 |

仓库同时提供独立工具包 `@ai-pier/codex-runtime`（[packages/codex-runtime/README.md](./packages/codex-runtime/README.md)），供已有自建启动器的宿主准备 Codex `app-server` 参数与仅子进程可见的凭据环境。

---

## 安装与构建

### 快速安装（推荐 · 零 Clone 开箱即用）

如已全局安装 `@ai-pier/cli`（`pier`），无需克隆或手动编译本仓库，一条命令即可自动安装并注册本机需要的运行时：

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

将生成的 `dist/packages/ai-pier-runtime-*.tgz` 与主仓库的 `install.sh`、`ai-pier-cli-*.tgz` 放进目标机器同一目录，执行 `bash install.sh` 即可自动完成安装与 `runtimes.json` 注册。

#### 方式二：本地构建 / 自定义 `runtimes.json`

执行 `npm run build` 后，在 `~/.local/state/ai-pier/runtimes.json`（或 `PIER_RUNTIME_CONFIG` 指定路径）填入绝对路径：

```json
[
  { "module": "/abs/path/to/runtime-extensions/dist/codex/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/claude/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/agy/index.js" },
  { "module": "/abs/path/to/runtime-extensions/dist/agy-app/index.js" }
]
```

重启 Pier 后运行 `pier doctor` 即可确认已加载的运行时与会话数。

---

## 配置说明

| 运行时    | `runtimes.json` 可选参数                             | 默认配置目录查找顺序                                   |
| --------- | ---------------------------------------------------- | ------------------------------------------------------ |
| `codex`   | `profile`、`executable`、`endpoint`                  | `CODEX_HOME` → `~/.codex`                              |
| `claude`  | `profile`、`executable`                              | `PIER_CLAUDE_HOME` → `CLAUDE_CONFIG_DIR` → `~/.claude` |
| `agy`     | `profile`、`executable`                              | `PIER_AGY_HOME` → `~/.gemini/antigravity-cli`          |
| `agy-app` | `profile`、`bridgeSocket`、`sidecarId`、`executable` | `PIER_AGY_APP_HOME` → `~/.gemini/antigravity`          |

> **解锁 Agy App 续聊与新建**：将内置 `./sidecar` 入口配置为 Antigravity Sidecar（写入 `~/.gemini/config/sidecars/ai-pier/sidecar.json` 并在 `~/.gemini/config/config.json` 启用），即可通过 `agentapi` 解锁实时续聊、新建会话、本机图片持久化落盘传递与跨会话 MCP 协作。

升级扩展时保持原 `profile` 路径不变，即可无损沿用已有会话 ID、单会话分享链接与投递账本记录。

---

## 联调验证

构建全部扩展并在主仓库安装 Chromium 后，运行串行隔离联调验证脚本：

```sh
npm run build
PIER_NATIVE_CODEX=1 PIER_NATIVE_WEB=1 node scripts/verify.mjs
```

如需联合验证额外的自定义扩展仓库，可显式传入其绝对路径：

```sh
node scripts/verify.mjs --extension-repo /abs/path/to/custom-extension tests/custom.test.ts
```

执行 `node scripts/verify.mjs --help` 查看完整参数。完整扩展协议规范见主仓库 [安装与编写运行时扩展](https://github.com/ai-pier/pier/blob/main/docs/runtime-extensions.md)。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
