<div align="center">

<a href="https://github.com/nfreeness/hermit"><img src="docs/assets/icon.png" width="112" alt="Hermit"></a>

# Hermit

### A local-first AI workspace

**Tasks, sessions, projects, files, Git, terminals, and usage in one place.**<br>
Your browser, desktop app, and phone see the same live state; where a task stands, what is blocking it, and what comes next all come back to the task.<br>
Execution is delegated to pluggable agent runtimes: Claude Code and Codex today, more on the way.

[![Release](https://img.shields.io/github/v/release/nfreeness/hermit?label=release&color=111111)](https://github.com/nfreeness/hermit/releases/latest) [![License](https://img.shields.io/badge/license-MIT-111111)](LICENSE)<br>
![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white) ![iOS](https://img.shields.io/badge/iOS-000000?logo=apple&logoColor=white) ![Android](https://img.shields.io/badge/Android-3DDC84?logo=android&logoColor=white) ![Web](https://img.shields.io/badge/Web-4285F4?logo=googlechrome&logoColor=white)

**[Download](https://github.com/nfreeness/hermit/releases/latest)** &nbsp;·&nbsp; **[Quick start](#quick-start)** &nbsp;·&nbsp; **[Documentation](docs/README.md)** &nbsp;·&nbsp; **[Contributing](#contributing)** &nbsp;·&nbsp; [简体中文](README.md) · **English**

<br>

<a href="docs/assets/demo.mp4"><img src="docs/assets/demo.gif" width="800" alt="Hermit: projects, two runtimes, changes, terminal, plugins, usage, and phone approval"></a>

</div>

<br>

## Is Hermit for you?

More sessions per project, more projects on one machine. What you need is not another list of sessions but an answer to “what should I do now, what is blocked, and what comes next?” Hermit puts that above the sessions:

- **Tasks are first-class**: a task can exist without a session, or link several. The board is the commitment layer; sessions are the evidence. The task layer is in development.
- **Changing runtimes does not mean changing workbenches**: Claude Code and Codex both plug in, and you pick one when creating a session. A session binds to one runtime for life; the UI narrows to what that runtime actually declares.
- **One place for the whole picture**: projects, sessions, files, Git, terminals, extensions, usage, and remote access in one workspace, with the same state on your phone, browser, and desktop.
- **Execution stays on your machine**: the server is the only execution point; the browser only displays output and takes input. Session records stay with their runtime, and Hermit never rewrites them.

If you only need a GUI for one CLI and do not need tasks, a global view, or multiple devices, Hermit may be heavier than you need.

## Quick start

**1 · Install.** Download the macOS installer (Apple Silicon / Intel) from [Releases](https://github.com/nfreeness/hermit/releases/latest), or run from source:

```bash
pnpm install
pnpm dev            # server :8788 + Vite :5173 + desktop window
```

`pnpm dev` uses an isolated state directory at `~/.hermit-ai-dev`; the first token is in `~/.hermit-ai-dev/token`. In a headless environment (CI, SSH), use `HERMIT_NO_DESKTOP=1 pnpm dev`.

**2 · Add a project.** Open the app and add a local directory from the sidebar. Session records are read from each runtime's own storage, and projects are grouped by directory.

**3 · Create a session and pick a runtime.** Choose Claude Code or Codex and start the first turn. Permissions, plan mode, compaction, and slash commands follow that runtime's own semantics.

Requirements: Node.js 24.24 (24.x only, aligned with Electron's bundled Node; see `.node-version`), pnpm, and at least one supported runtime (Claude Code CLI or Codex) that works in a terminal. For a production build, use `pnpm start` (defaults to http://localhost:8787; the token is in `~/.hermit-ai/token`).

Native mobile shells: `pnpm app:android:install` (Android) and `pnpm app:ios` (iOS). They load the server's web UI and only add capabilities the browser cannot provide, such as QR pairing, tokens, back navigation, and system bars. See [Mobile app](docs/MOBILE-APP.md).

## Features

### Tasks (in development)

A board, an inbox, task details, and starting a session from a task. A task can have no session or several; progress is derived from execution facts rather than dragged by hand. Tasks, proposals, and evidence are Hermit's own data, stored in `~/.hermit-ai`, and never written into a runtime's session records.

Task follow-up, reporting, and triage also run through the installed runtime you choose; Hermit only owns task state, events, scheduling, and context, and does not build its own bot or agent loop.

### Runtimes

Choose Claude Code or Codex when creating a session. A session binds to one runtime for life and does not switch mid-session; switching runtimes means creating a new session. Each runtime narrows the UI to the capabilities it actually declares.

Hermit does not implement its own agent runtime: execution, session, and permission semantics follow each runtime's own behavior. Adding a runtime requires implementing Hermit's runtime contract and providing its read side; it is not a configuration change.

### Sessions and workspace

Add local projects, browse each runtime's session records, create or resume sessions, search globally, pin, archive, rename, delete, and fork. Order sessions by hand or by recent update, synced across devices. Conversations support streaming text, thinking, tool calls and results, TodoWrite to-do lists, subagents, background tasks, images, duration and cost, and copying a reply.

The workspace is a main menu, project tree, chat, right-hand workbench, and a real PTY terminal at the bottom. Panels resize and remember their state. The right panel offers read-only file browsing and preview, read-only Git status and diff, subagents, and background tasks; file references in the transcript open in-app and jump to the line.

### Composer and interaction

`@` references sessions, project files, and folders; `/` opens the skill and command palette; `/compact` compacts manually. Normal, plan, and goal modes, plan approval cards, a native `/goal` status bar, and permission levels that match the runtime, with the mode saved server-side.

### Multiple devices

Browser / PWA, macOS desktop app (thin Electron shell), iOS app, and Android app share one web UI. The server is the only execution point and broadcasts over WebSocket; sessions, run state, and task state agree everywhere, while terminal, layout, current session, and scroll position stay local to each window.

### Extensions, usage, and remote

Plugin / skill / hook / MCP panels grouped by global, built-in, and project scope; usage analysis grouped by project and time; external CLI and desktop session state; remote connections and device pairing.

## Architecture

```
browser / desktop shell / phone
        │  WebSocket /ws, /ws/term + REST /api
        ▼
   Node server (single execution point)
   ├─ agent/      RunManager, runtime registry, background tasks
   ├─ claude/     Claude Code read side, capabilities, extensions, settings
   ├─ codex/      Codex connection and read side
   ├─ costs/      usage index (SQLite ledger), pricing, aggregation
   ├─ http/       project / session / attachment / file / Git APIs, auth
   ├─ read-model/ session projection, background parsing, reconciliation
   ├─ terminal/   node-pty pool and /ws/term
   ├─ state/      devices, pairing, audit, app state
   └─ ws/         broadcast, snapshots, heartbeat
        │
        ├─ each runtime's session storage (read-only by default, shared with its CLI)
        └─ ~/.hermit-ai/   app state, tasks, proposals, evidence
```

- **Single execution point**: every authorized client sees the same run stream; no polling.
- **No second harness**: Hermit does not implement an agent runtime; each runtime follows its own native protocol, and Hermit only drives, presents, and organizes it.
- **Read-only runtime storage**: session files of every runtime are read-only by default, except for that runtime's native rename and delete actions that the user explicitly triggers.
- **External state**: pins, archive, model selection, and context snapshots live in `~/.hermit-ai`; tasks, proposals, and evidence are Hermit's own data and never rewrite a runtime's transcript.

For the full module, protocol, and data-flow description, see [Architecture](docs/ARCHITECTURE.md) (Chinese).

## Documentation

| Document | Contents |
| --- | --- |
| [Contributing](CONTRIBUTING.md) | Environment, verification, code conventions, commit rules, PR flow |
| [Architecture](docs/ARCHITECTURE.md) | Process model, modules, protocol, data flow |
| [Usage](docs/USAGE.md) | Interface, session operations, shortcuts, notifications |
| [Remote access](docs/REMOTE-ACCESS.md) | Phones, Tailscale, HTTPS, pairing |
| [Mobile app](docs/MOBILE-APP.md) | iOS/Android native shells, bridge, pairing, system bars |
| [Operations](docs/OPERATIONS.md) | Environment variables, data directories, builds, troubleshooting |
| [Development](docs/DEVELOPMENT.md) | Scripts, tests, debugging, code conventions |
| [Styles and themes](docs/CSS-ARCHITECTURE.md) | Tokens, cascade, component rules |
| [Conversation view](docs/CONVERSATION-INTEGRITY.md) | Session record view parsing, display chain, plan folding |
| [Costs](docs/COSTS.md) | Usage sources, ledger, pricing, aggregation |
| [Runtime parity](docs/CLI-PARITY.md) | Capability mapping and known differences per runtime |
| [Security model](docs/SECURITY.md) | Auth, source allow-list, terminal and file boundaries |

The documentation index and maintenance rules are in [docs/README.md](docs/README.md).

## Known limitations

- No accounts, cloud relay, or built-in code editor.
- The task layer is in development; until it ships, tasks are managed indirectly through sessions and the existing workbench.
- Adding a runtime requires implementing Hermit's runtime contract and providing its read side; it is not a configuration change.
- No built-in browser panel; define the execution architecture before reintroducing one.
- The terminal uses the login shell by default; Windows PTY support is unverified.
- The desktop app produces macOS arm64 and x64 dmg files; Windows and Linux are unverified.
- Fragments of an interrupted run that have not been written to the session record are not persisted; after a refresh, disk records are authoritative.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) (Chinese) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) (Chinese). CI runs formatting, types, unit and server tests, the web build, and a separate e2e job with a deterministic sandbox corpus on ubuntu and macos. Report vulnerabilities through [SECURITY.md](SECURITY.md), not a public issue.

## License

MIT, see [LICENSE](LICENSE). Third-party components and each runtime binary remain under their respective licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

The desktop release bundles each runtime binary exactly as its publisher ships and signs it. Use of Claude Code is subject to [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance), and use of Codex is subject to [OpenAI's terms](https://openai.com/policies/terms-of-use/); each user authenticates with their own credentials, and Hermit does not pay for, resell, or intermediate runtime usage.

This is an unofficial project. It is not affiliated with or endorsed by Anthropic or OpenAI; Claude Code is provided by Anthropic, and Codex is provided by OpenAI.
