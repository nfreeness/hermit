# Hermit

[简体中文](README.md) | **English**

**The task workspace for Claude Code.**

Claude Code executes; you keep the whole picture. Projects, sessions, files, Git, terminals, and usage live in one place, and your browser, desktop app, and phone see the same live state. The task layer is in development for v0.2; once it ships, every task will show where it stands, what is blocking it, and what comes next.

The browser only displays output and takes input; sessions run on a Node process on your machine through the official `@anthropic-ai/claude-agent-sdk`, so your phone, browser, and desktop app all see the same live session.

No second harness: execution, session, and permission semantics follow Claude Code itself (resume, permissions, plan mode, `/goal`, slash commands, jsonl). The workbench can add presentation, organization, and cross-device capabilities, but it reuses the same execution and session model.

<p align="center">
  <a href="docs/assets/demo.mp4"><img src="docs/assets/demo.gif" alt="Hermit demo: projects, sessions, task cards, changes, terminal, skills, usage, and a live run" width="880"></a>
</p>

<p align="center"><sub>Shown at 1.4× speed; <a href="docs/assets/demo.mp4">watch the full 1080p video</a></sub></p>

This is an unofficial project. It is not affiliated with or endorsed by Anthropic; Claude Code is provided by Anthropic.

> Project documentation under `docs/` is currently written in Chinese.

## Features

- **Sessions**: add local projects, browse `~/.claude/projects`, create or resume sessions, global search, pin, archive, rename, delete, and fork; drag to reorder within a project, with manual / recently-updated ordering synced across devices; pins and custom sections; browser-style back / forward per session tab.
- **Conversation**: streaming text, thinking, tool calls and results, TodoWrite task cards, subagents, background tasks, images, copy reply, duration and cost; three-level process grouping, head-and-tail tool output folding, failure status pills, and a message navigator.
- **Composer**: `@` references for sessions, files, and folders; `/` palette for skills and commands; manual `/compact`.
- **Interaction modes**: normal / plan / goal, plan approval cards, native `/goal` status bar, permission levels identical to the CLI, with the mode saved server-side.
- **Workspace**: main menu, project tree, chat, right-hand workbench, and a real PTY terminal at the bottom; panels resize and remember their state, sidebar collapse survives restarts, and the title bar holds session and panel actions.
- **Right panel**: read-only file browsing and preview, read-only Git status and diff, subagents, background tasks; file references in the transcript open in-app and jump to the line.
- **Extensions, usage, and remote**: plugin / skill / hook / MCP panels grouped by global, built-in, and project scope; usage analysis grouped by project and time; external CLI and Claude Desktop session state; remote connections and device pairing.
- **Multi-platform**: browser / PWA, macOS desktop app (thin Electron shell), iOS and Android apps. Phones and desktop share one web UI; the server is the only execution point and broadcasts over WebSocket.
- **Themes**: graphite and clay families, each with light, dark, and follow-system modes.
- **Export**: export sessions as Markdown or HTML.

## Roadmap

- **v0.1 execution workbench**: projects, sessions, permissions, terminal, extensions, usage, and multi-device support, available now.
- **v0.2 task workspace**: tasks, project phases, task-to-session links, and progress derived from real execution, in development.

## Download

macOS installers (Apple Silicon / Intel) are on the [Releases](https://github.com/nfreeness/hermit/releases/latest) page; iOS and Android builds currently come from source (see below).

## Quick start

Requirements: Node.js 22.19+ (Node 24 and 26 verified), pnpm, and an installed and signed-in Claude Code CLI (`claude` works in a terminal).

```bash
pnpm install
pnpm dev            # server :8788 + Vite :5173 + desktop window
```

`pnpm dev` uses an isolated state directory at `~/.hermit-ai-dev`; the first token is in `~/.hermit-ai-dev/token`. In a headless environment (CI, SSH), use `HERMIT_NO_DESKTOP=1 pnpm dev`.

Production build and start: `pnpm start` (defaults to http://localhost:8787; the token is in `~/.hermit-ai/token`).

Native mobile shells: `pnpm app:android:install` (Android) and `pnpm app:ios` (iOS). They load the server's web UI and only add capabilities the browser cannot provide, such as QR pairing, tokens, back navigation, and system bars. See [docs/MOBILE-APP.md](docs/MOBILE-APP.md) for implementation, commands, and the bridge contract.

For development details, tests, and desktop packaging, see [Development and testing](docs/DEVELOPMENT.md) (Chinese). For phone and external access, see [Remote access](docs/REMOTE-ACCESS.md) (Chinese).

## Architecture

```
browser / desktop shell / phone
        │  WebSocket /ws, /ws/term + REST /api
        ▼
   Node server (single execution point)
   ├─ agent/     RunManager, Claude Agent SDK, background tasks
   ├─ claude/    jsonl parsing, session operations, capabilities, Claude settings
   ├─ costs/     usage index (SQLite ledger), pricing, aggregation
   ├─ http/      project / session / attachment / file / Git APIs, auth
   ├─ read-model/ session projection, background parsing, reconciliation
   ├─ terminal/  node-pty pool and /ws/term
   ├─ state/     devices, pairing, audit, app state
   └─ ws/        broadcast, snapshots, heartbeat
        │
        ├─ ~/.claude/projects/<project>/<session>.jsonl   shared with the CLI, read-only by default
        └─ ~/.hermit-ai/                                  application state
```

- **Single execution point**: every authorized client sees the same run stream; no polling.
- **No second harness**: prefer the official SDK; use the CLI / stream-json only for capabilities the SDK does not expose.
- **Read-only session files**: `~/.claude/projects` is read-only by default, except for Claude Code's native rename and delete actions that the user explicitly triggers.
- **External state**: pins, archive, model selection, and context snapshots live in `~/.hermit-ai`; jsonl files are not modified.

For the full module, protocol, and data-flow description, see [Architecture](docs/ARCHITECTURE.md) (Chinese).

## Documentation

| Document | Contents |
| --- | --- |
| [Architecture](docs/ARCHITECTURE.md) | Process model, modules, protocol, data flow |
| [Security model](docs/SECURITY.md) | Auth, source allow-list, terminal and file boundaries |
| [Usage](docs/USAGE.md) | Interface, session operations, shortcuts, notifications |
| [Remote access](docs/REMOTE-ACCESS.md) | Phones, Tailscale, HTTPS, pairing |
| [Mobile app](docs/MOBILE-APP.md) | iOS/Android native shells, bridge, pairing, system bars |
| [Operations](docs/OPERATIONS.md) | Environment variables, data directories, builds, troubleshooting |
| [Development](docs/DEVELOPMENT.md) | Scripts, tests, debugging, code conventions |
| [Styles and themes](docs/CSS-ARCHITECTURE.md) | Tokens, cascade, component rules |
| [Desktop and remote](docs/DESKTOP-REMOTE.md) | Electron shell, cache, pagination, background tasks |
| [Device tokens](docs/DEVICE-TOKENS.md) | Pairing codes, multi-device keys, revocation |
| [Conversation view](docs/CONVERSATION-INTEGRITY.md) | jsonl view parsing, display chain, plan folding |
| [Costs](docs/COSTS.md) | Usage sources, ledger, pricing, aggregation |
| [CLI parity](docs/CLI-PARITY.md) | Capability mapping and known differences from the CLI |
| [Desktop updates](docs/DESKTOP-UPDATE.md) | Update state machine, manifest, release assets |

The documentation index and maintenance rules are in [docs/README.md](docs/README.md).

## Known limitations

- No accounts, cloud relay, third-party CLI adapters, or built-in code editor.
- No built-in browser panel; define the execution architecture before reintroducing one.
- The terminal uses the login shell by default; Windows PTY support is unverified.
- The desktop app produces macOS arm64 and x64 dmg files; Windows and Linux are unverified.
- Fragments of an interrupted run that have not been written to jsonl are not persisted; after a refresh, disk records are authoritative.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) (Chinese) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) (Chinese). CI runs formatting, types, unit and server tests, the web build, and a separate e2e job with a deterministic sandbox corpus on ubuntu and macos. Report vulnerabilities through [SECURITY.md](SECURITY.md), not a public issue.

## License

MIT, see [LICENSE](LICENSE). Third-party components and the Claude Code binary remain under their respective licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The desktop release bundles the Claude Code binary exactly as Anthropic publishes and signs it. Use of Claude Code is subject to [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance); each user authenticates with their own Anthropic credentials, and Hermit does not pay for, resell, or intermediate Claude usage.
