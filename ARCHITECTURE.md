# MiniCode Architecture

[简体中文](./ARCHITECTURE_ZH.md)

This document describes the lightweight architecture decisions behind `mini-code`.
The goal is not to build a giant all-in-one terminal agent platform, but to prioritize the most valuable execution loop, interaction experience, and safety boundaries.

## Design Principles

MiniCode prioritizes these capabilities:

1. the main `model -> tool -> model` loop
2. full-screen TUI interaction rhythm
3. directory awareness, permission checks, and dangerous-action confirmation
4. a componentized transcript / tool / input UI structure
5. a user-reviewable file modification flow

In other words, MiniCode is a smaller, more controllable terminal coding assistant.

## Current implementation focus

- Keep the skeleton of the `model -> tool -> model` loop
- Keep a unified tool contract and centralized registration
- Keep a message-driven terminal interaction rhythm
- Keep safety boundaries: path permissions, command permissions, and write approval
- Keep Claude Code-inspired extension points: local skills and MCP-backed tools
- Keep long-running sessions usable through append-only session history, compact boundaries, provider-usage context accounting, large tool-output replacement, deterministic snip compact, and context collapse projection

## Planned / not yet built

- Full Ink/React rendering stack
- Bridge / IDE two-way communication
- Remote session
- Persistent agent definitions, nested agents, and more advanced task-swarm orchestration (the minimal sub-agent runtime is implemented)
- LSP
- Skill marketplace
- More complex permission modes
- Feature-flag system
- Telemetry / analytics
- Layered project memory and richer session search (basic layered memory loading is now implemented)

## Current implementation

- `src/index.ts`: CLI entry
- `src/agent-loop.ts`: multi-turn tool-calling loop
- `src/agents/manager.ts`: in-memory sub-agent lifecycle, concurrency limit, waiting, and cancellation
- `src/agents/worker-prompt.ts`: minimal read-only worker system prompt
- `src/tools/sub-agents.ts`: root-only `spawn_agent`, `list_agents`, `wait_agent`, and `close_agent` tools
- `src/tool.ts`: registration, validation, execution
- `src/tools/*`: `list_files` / `grep_files` / `read_file` / `write_file` / `edit_file` / `patch_file` / `modify_file` / `run_command` / `web_fetch` / `web_search` / `ask_user` / `load_skill`
- `src/config.ts`: uses dedicated `~/.mini-code`
- `src/skills.ts`: scans `.mini-code/skills` and compatible `.claude/skills` directories
- `src/mcp.ts`: launches stdio MCP servers, negotiates framing compatibility, and wraps remote MCP tools into local tool definitions
- `src/background-tasks.ts`: minimal background shell task registry used by `run_command` and the TUI
- `src/manage-cli.ts`: manages persisted MCP configs and installed local skills
- `src/anthropic-adapter.ts`: Anthropic-compatible Messages API adapter with thinking-block preservation across tool-call turns
- `src/openai-adapter.ts`: OpenAI-compatible Chat Completions SSE adapter with fragmented tool-call assembly, tool-result replay, and explicit context/output/tool-capability enforcement
- `src/utils/token-estimator.ts`: structured token accounting. Provider-reported usage is the primary source when available; local estimation is reserved for missing usage and for tail messages after the latest provider usage boundary.
- `src/utils/tool-result-storage.ts`: persists oversized tool results under MiniCode's local data directory, replaces visible context with a preview plus path, and reuses stable replacements across a run.
- `src/compact/*`: context compression and auto-compact. Includes context collapse projection layer (summarizable-span identification and replacement), deterministic snip compact (safe middle-history removal protecting edits and errors), and structured accounting integration. Auto-compact uses structured accounting totals, and compaction marks retained pre-compact provider usage stale.
- `src/mock-model.ts`: offline fallback adapter
- `src/permissions.ts`: path, command, and edit approval with allowlist / denylist
- `src/session.ts`: multi-session persistence with append-only JSONL, parentUuid tree structure, compact boundary, session forking, and expiry cleanup
- `src/memory.ts`: layered instruction file loading (`MINI.md` / `CLAUDE.md` / `.mini-code/rules/*.md`), upward directory walk, `@path` includes, `/memory` reporting, content deduplication, and capacity-limited rendering
- `src/init.ts`: project bootstrapping — creates `.mini-code/`, adds MiniCode entries to `.gitignore`, and generates a `MINI.md` template with auto-detected stack (languages, frameworks, verification commands). Idempotent `/init` slash command.
- `src/file-review.ts`: diff review before writing files
- `src/tui/*`: transcript / chrome / input / screen / markdown terminal components

## Runtime State Model

MiniCode keeps runtime state deliberately simple:

- Conversation messages stay in memory during a turn and are appended to the session log after successful turns.
- Sessions are stored per working directory in `~/.mini-code/projects/` as JSONL events, with `parentUuid` links for ordinary event chains and compact boundaries for summarized history.
- Resuming a session loads messages from the latest compact boundary, while transcript reconstruction can still use the full event stream.
- Provider usage is attached to assistant-side response boundaries and treated as the source of truth for context accounting whenever it is fresh.
- Local token estimation is only a fallback or a tail estimate after the latest provider usage boundary.
- Very large tool outputs are moved out of the prompt context and stored under `~/.mini-code/tool-results/`, leaving the model a preview and a path to the full output.

## Multi-agent MVP

The multi-agent implementation is intentionally a small, readable loop:

1. The root calls `spawn_agent` to create an in-memory worker. Each worker has its own message array and `AbortController`.
2. Workers share the model adapter with the root, but every model request receives an explicit tool list. Workers only get file search/read, skill loading, and web research tools.
3. Workers cannot edit files, run commands, ask the user, or create more agents. The root owns every code change.
4. At most 3 workers may be `running`. `wait_agent` collects reports; `close_agent` aborts an active model request and prevents another tool or model step.
5. While workers run, the TUI footer shows `SUB-AGENTS n/3 RUNNING`. The foreground interaction model remains unchanged.

This MVP does not persist workers, load `.claude/agents`, support nesting, isolate worktrees, or allow live user steering. Its teaching focus is the four essential ideas: isolated context, restricted tools, background promises, and lifecycle control.

## Why it is good for learning

One strength of MiniCode is that it delivers Claude Code–like behavior and core architectural ideas in a much lighter implementation.

That makes it well suited to:

- Learning the basic pieces of a terminal coding agent
- Studying tool-calling loops
- Understanding root/worker context isolation, tool isolation, and cancellation
- Understanding permission approval and file review flows
- Seeing how skills and external MCP tools can be added without a heavy plugin platform
- Seeing a lightweight Claude Code-style distinction between foreground tool execution and background shell tasks
- Studying how session restore, compact boundaries, provider usage, and large output storage fit into a compact runtime
- Experimenting with how terminal UIs are organized
- Customizing further on top of a small codebase

## Future improvements

1. A more complete virtual-scrolling transcript
2. Richer input editing behavior
3. A finer-grained tool execution status panel
4. Session history and project memory (session persistence and basic layered memory loading are now implemented)
5. Stronger UI componentization
