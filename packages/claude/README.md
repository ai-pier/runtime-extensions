# Claude Code adapter

Reads the current local account's original session catalog and parent-linked chat history through Anthropic's TypeScript Agent SDK. `createClaudeAdapter({ profile, executable })` binds one runtime to its profile and CLI. Each SDK reader uses a worker with a private `CLAUDE_CONFIG_DIR`. The extension defaults to `~/.claude`. Metadata and messages can be read by native UUID directly after a restart.

The catalog, direct lookup and transcript each report the native session activity. One `claude agents --json` call covers a catalog snapshot. For a listed session the adapter reads the same profile’s `sessions/<pid>.json` and matches the session ID, PID and process start time before using `status` and `statusUpdatedAt`. Claude’s `busy` means running, `idle` and `shell` mean the agent is idle, and `waiting` means the native client needs input. That record does not identify the prompt as an approval. An older live registration without status reports `unknown`. A session absent from the local inventory reports `idle`. A failed inventory probe reports `unknown`.

File observation uses Chokidar with initial events disabled. It watches changes to main `projects/<project>/<uuid>.jsonl` transcripts and `sessions/<pid>.json` registrations. A change schedules a fresh native read through the same adapter. The watcher remembers the registered owner of a PID so a file removal can notify its original session.

History keeps the native branch order and timestamps. A user prompt UUID anchors the items in its turn. Calls and results share one step through their native tool-use ID, including calls made by server-side tools and remote MCP servers. A result whose call is outside the selected history remains visible. Edits carry the requested before and after snippets when the native result confirms success with the original input. Only the public text of a thinking block reaches the browser. Redacted thinking becomes a marker, and binary attachments carry display metadata. The SDK selects the conversation branch. The reader restores metadata and local command output by UUID within each selected segment. See [Anthropic’s thinking response format](https://platform.claude.com/docs/en/build-with-claude/extended-thinking).

`read(id, { recentTurns })` and `readHistory(id, { before, turns })` return whole turns from the same SDK branch. A cursor identifies its session, exclusive boundary, and the revision of the preceding history. If that history changes, the source returns `history_changed`. The profile worker caches bounded normalized snapshots by the transcript's physical identity and file version. The first read of a changed file still runs the SDK's canonical branch projection. For event observation, the worker compares turn revisions with the durable checkpoint and returns message bodies only for the affected turns.

## Claude-compatible transcript protocol

Claude Code and compatible CLIs can record generated data in messages with a user role. The raw title reader and the projected branch use the same input classification. A custom title takes precedence, followed by the first genuine prompt in the bounded metadata window. Image-only and document-only prompts have localized titles.

| Native record                                                                                                      | Timeline and turn semantics                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Human text, images and documents                                                                                   | Open a turn anchored by the prompt UUID. Explicit `origin.kind = human` preserves literal XML examples.                                                                         |
| `task-notification` origin or legacy task envelope                                                                 | Project the direct summary and status as a system notice. Omit IDs, output paths, results, usage and worktree metadata. A notification alone does not change the running state. |
| `command-name`, `command-message`, `command-args`, `skill-format`                                                  | Show one local command notice for the fragment. Plain slash-prefixed text remains a prompt.                                                                                     |
| `local-command-stdout`, `local-command-stderr`, `local-command-caveat`, `bash-input`, `bash-stdout`, `bash-stderr` | Keep terminal input and output in work details. The caveat has a short label.                                                                                                   |
| `teammate-message`, `channel`, `tick`, `plugin-monitor-event`, `fork-boilerplate`, `system-reminder`               | Keep generated events in work details without creating a user turn.                                                                                                             |
| `isMeta`, `is_meta`, `isVisibleInTranscriptOnly`, `sourceToolUseID`, non-human origins                             | Exclude these records from title and prompt selection. Only records selected by the SDK reach the timeline.                                                                     |
| `tool_result`, `toolUseResult`, `tool_use_result`                                                                  | Preserve tool correlation and structured plan results. Never classify embedded tool output as a prompt.                                                                         |
| `compact_boundary`, `isCompactSummary`                                                                             | Keep linked history in its turn. A missing logical parent starts an independent segment. The summary itself cannot prove activity.                                              |
| Native interruption markers and terminal assistant stops                                                           | Close activity. A later assistant tool stop provides evidence of work resuming.                                                                                                 |
| Stream `system`, `user`, `stream_event`, `assistant`, `result`                                                     | Initialization and matching input replay participate in delivery. Only top-level assistant text deltas reach the live text channel. The persisted history owns notifications.   |

Both JSONL files and stdout use LF or CRLF frame boundaries. Unicode line and paragraph separators inside JSON strings remain intact. In the default React flow, a failed notice can appear alongside an answer. Other notices are available in the work disclosure. A new cycle after a final answer can have an empty prompt and share the original turn ID.

## Native continuation

For a follow-up, the adapter checks the original working directory and the installed CLI's `claude agents --json` inventory. A live local session is view-only here. Close it normally in its native application to continue it from the web. If the project directory or the native inventory cannot be read, history remains available. The daemon serializes its own sends per session.

A supported stopped session is explicitly resumed in its original working directory using `claude --print --resume <uuid>`. The message goes through stdin. The original CLI executes the turn with manual permissions. A requested tool approval stays ungranted; the user can return to the native client to resolve it. Confirmation requires a successful native result for that same UUID. After an interrupted or ambiguous write, check the original transcript; nothing automatically resubmits it. The native inventory is a point-in-time observation of the same local account. Another program independently resuming the same stopped conversation at the same moment is outside this CLI contract.

The native loopback regression creates the initial transcript with a real CLI, then asks a fresh adapter to continue it. Only the model response is synthetic. Both the native history and model request must contain the original context.

```sh
PIER_NATIVE_WEB=1 node scripts/verify.mjs tests/native-web.test.ts
```

See [Anthropic's session API](https://code.claude.com/docs/en/agent-sdk/sessions) and [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference).
