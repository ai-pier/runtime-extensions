# @ai-pier/runtime-acp

Connect a local Agent Client Protocol (ACP) agent to Pier over stdio. Install and authenticate the agent CLI on the origin device. Use Node.js 24.12 or later and a Pier host that calls `identify(options)` to resolve each runtime's ID and label.

## Configure an agent

After building the [runtime extensions](../../README.md#install--build), add an entry to `runtimes.json` for each agent. Replace the example module paths with the absolute path to the built entry point.

```json
[
  {
    "module": "/opt/runtime-extensions/dist/acp/index.js",
    "options": { "preset": "gemini" }
  },
  {
    "module": "/opt/runtime-extensions/dist/acp/index.js",
    "options": { "preset": "opencode" }
  },
  {
    "module": "/opt/runtime-extensions/dist/acp/index.js",
    "options": {
      "id": "team-agent",
      "label": "Team Agent",
      "command": "/opt/team/bin/agent",
      "args": ["serve", "--acp"],
      "profile": "/home/me/.team-agent",
      "env": { "LOG_LEVEL": "warn" }
    }
  }
]
```

| Preset     | Default ID     | Label      | Command    | Arguments   |
| ---------- | -------------- | ---------- | ---------- | ----------- |
| `gemini`   | `acp-gemini`   | Gemini CLI | `gemini`   | `["--acp"]` |
| `opencode` | `acp-opencode` | OpenCode   | `opencode` | `["acp"]`   |

You can override any preset default. A custom agent requires both `id` and `command`. Its label defaults to the ID and its arguments default to `[]`. IDs must match `^[a-z][a-z0-9-]{0,23}$`. Labels must contain 1–80 characters. Use an executable name or path for `command` and one string per argument in `args`. Pier launches the process without a shell. Unknown options and non-string environment values are rejected.

## Profiles and identity

For two instances of one preset, assign distinct runtime IDs and profile directories, for example `{"preset":"gemini","id":"gemini-work","profile":"/home/me/.gemini-work"}` and `{"preset":"gemini","id":"gemini-home","profile":"/home/me/.gemini-home"}`. Pier uses the ID to choose where to create a session. The ID and resolved profile path together identify the source for session IDs, locators and Pier MCP. Keep both stable across upgrades.

With `profile` set, the child process receives `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` under the profile's `config`, `data`, `state` and `cache` directories. The following variables are also set. Explicit `env` entries take precedence.

| Agent      | With a profile                         | Source path without a profile, in priority order                            |
| ---------- | -------------------------------------- | --------------------------------------------------------------------------- |
| Gemini CLI | `GEMINI_CLI_HOME=<profile>`            | `GEMINI_CLI_HOME`, `~/.gemini`                                              |
| OpenCode   | `OPENCODE_CONFIG_DIR=<profile>/config` | `OPENCODE_CONFIG_DIR`, `$XDG_DATA_HOME/opencode`, `~/.local/share/opencode` |
| Custom     | `PIER_ACP_PROFILE=<profile>`           | `PIER_ACP_PROFILE`, home directory                                          |

## Capabilities and approvals

Pier probes `initialize` on startup. If the CLI is unavailable, Pier can still start and the next operation retries the connection.

- An explicit `sessionCapabilities.new: false` disables creation. Image input requires `promptCapabilities.image: true`, otherwise a prompt with images fails with `409 image_input_unavailable`.
- Pier injects stdio MCP servers only when the host provides them and the agent advertises `mcpCapabilities` with stdio enabled. An empty object enables stdio. Omitting the object or setting `stdio: false` disables it.
- Only advertised permission modes and models appear. An agent may first advertise them when opening a session. With no modes, the list is empty. With no model catalog, model queries return `409 reply_settings_unavailable`. Checking models never creates a session.
- Permission requests wait for an explicit decision. Interrupting sends `session/cancel`, cancels pending approvals and retains final updates until the prompt stops.

## Recovery after restart

The agent owns the transcript. `<stateDir>/acp/locators.sqlite` stores only the source, public native ID, raw ACP session ID and working directory. Pier keeps valid, unclaimed native IDs unchanged. Other IDs become `acp_` followed by the first 32 hexadecimal digits of the raw ID's SHA-256 hash. Only the raw ID goes back to the agent.

Pier uses the host's state directory, then `PIER_STATE_DIR`, `$XDG_STATE_HOME/ai-pier` or `~/.local/state/ai-pier`. Keep this directory to reopen a known session directly. History requires `session/load`. Sending can also use `session/resume` when available. A missing session returns 404 and unsupported recovery returns 409. Neither case creates a replacement.

Agents advertising `session/list` can also discover sessions created outside Pier. Otherwise Pier lists known sessions and verifies saved locators with `session/load` when supported.
