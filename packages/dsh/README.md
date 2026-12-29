# @ai-pier/runtime-dsh

Official DeepSeek Harness (`dsh`) native runtime adapter for AI Pier.

## Architecture

- **Read-only cold storage discovery & transcript projection**: Reads `$DSH_HOME/sessions` (SQLite segment store at `.segments/sessions.sqlite`, optional `.cold` Zstandard archives, and JSONL/Zstandard generation logs) without launching subprocesses or modifying native state or `.credentials.yaml`.
- **Live ACP driver (`dsh --profile acp`)**: Lazily spawns `dsh --profile acp` over stdio NDJSON JSON-RPC 2.0 using `json-rpc-2.0`, `split2`, and `zod`. Supports `session/new` (with stdio Pier MCP injection), `session/resume`, `session/set_config_option` (`model` and `reasoning_effort`, both idle and mid-turn), `session/prompt`, `session/cancel`, `session/request_permission`, and `session/close`.

## Runtime Options

```json
{
  "executable": "dsh",
  "args": ["--profile", "acp"],
  "profile": "/path/to/dsh-home",
  "env": {}
}
```

## Custom OpenAI-Compatible Gateways (`acp` Profile)

In `@deepseek-ai/dsh@0.4.0-rc.2`, the built-in `acp` profile (`id: acp`) defines its own independent default model configuration. When routing `dsh --profile acp` through a custom OpenAI-compatible gateway, make sure your DSH configuration overrides the provider and model on the `id: acp` profile (in addition to any default CLI profile), otherwise `dsh --profile acp` will continue using its built-in `acp` default provider/model.
