# Agent Orchestrator (`ao`)

A local app that coordinates Claude Code, Codex and Gemini CLI through a Web UI, the command line, Telegram, an SSH workspace and a local terminal. Use a single agent or a team (a Lead plus workers), watch the commands they run, approve changes, ask follow-up questions and keep a per-project history.

Agents run through the official CLIs, installed and signed in on your machine. Orchestrator needs no API key of its own to drive them; model access, quotas and billing follow each CLI's account and provider.

## Quick start

### 1. Install

You need **Node.js 18+** ([nodejs.org](https://nodejs.org)), **git** (to download skills) and an **OpenSSH client** if you use SSH (built into Windows 10+, macOS and Linux). No C++ build tools are needed.

```sh
npm install -g ao-orchestrator
```

### 2. Install and sign in to at least one agent CLI

Orchestrator uses the official CLIs signed in with your own accounts; no separate API key.

| Agent | Install | Sign in |
|---|---|---|
| Claude Code | `npm install -g @anthropic-ai/claude-code` | `claude auth login` |
| Codex | `npm install -g @openai/codex` | `codex login` |
| Gemini CLI | `npm install -g @google/gemini-cli` | run `gemini`, choose **Login with Google**, then type `/quit` |

You can also do this in the UI: **Setup › Agents** → **Install** / **Sign in**, then **Refresh**. Check with `ao agents`.

### 3. Open it in your project folder

```sh
cd /path/to/your/project
ao ui
```

Your browser opens `http://127.0.0.1:4317` (if the port is busy, the next free one is used). Open **Tasks**, type a goal, pick an agent and run it. Options: `ao ui --port 4320`, `ao ui --no-open`. Running `ao ui` again in the same folder reopens the instance that is already running.

On first start, public skills are downloaded in the background into `~/.agent-orchestrator/skills-library`; **Setup › Skills** fills in when the download finishes.

### 4. Basic setup (optional)

| To | Go to |
|---|---|
| Change the default agent, model or permission rules | **Setup › Agents** |
| Save SSH passwords/keys so the app signs in for you | **Setup › Credentials**: set a vault password (once), then add logins |
| Add SSH servers | **Inventory** → **Add host**, or **Import…** a CSV file; open a terminal in the **SSH** tab → **Connect** |
| Control it from Telegram | **Setup › Telegram**: create a bot with [@BotFather](https://t.me/BotFather), paste the token, send `/start` to the bot, click **Find my user ID**, then **Save and connect** |
| Share task history between computers | **Setup › Sessions**, or `ao sessions "<a Drive/OneDrive folder>"` |

The Telegram token is kept in memory only; to reconnect automatically after a restart, set the `AO_TELEGRAM_BOT_TOKEN` environment variable.

Common environment variables: `AO_PORT` (default port), `AO_HOME` (data folder, default `~/.agent-orchestrator`), `AO_SKIP_SKILLS=1` (do not download skills), `AO_SKILLS_DIR` (where downloaded skills go).

### 5. Where your data lives, updating and uninstalling

All data stays on your machine and is not sent anywhere:

- `~/.agent-orchestrator/`: configuration, custom agents, the encrypted SSH vault, downloaded skills.
- In the project folder: `.ao/` (tasks, logs, sessions) and `artifacts/` (files tasks produce). The app puts a `.gitignore` in both, so they stay out of your project's git.

```sh
npm update -g ao-orchestrator      # update
npm uninstall -g ao-orchestrator   # uninstall; the data above is kept, delete it by hand if you want
```

## Reading this document

The first part describes how the source is built and how it runs; the later parts walk through each feature of the UI.

- [Quick start](#quick-start)
- [Tech stack](#tech-stack)
- [Running from source and choosing a project](#running-from-source-and-choosing-a-project)
- [Architecture and flow](#architecture-and-flow)
- [Source map](#source-map)
- [Data and process lifecycle](#data-and-process-lifecycle)
- [Development and testing](#development-and-testing)
- [Studio workspace](#studio-workspace), [SSH Workspace](#ssh-workspace), [Conversation settings](#conversation-settings)
- [Permissions and rules](#permissions-and-rules), [SSH vault](#ssh-vault), [Telegram and the local gateway](#telegram-and-the-local-gateway)
- [How context is passed](#how-context-is-passed), [Environment variables](#environment-variables)

## Tech stack

Versions below come from [package.json](package.json), not from the AI CLIs installed on a machine.

| Layer | Technology | Use in the source |
|---|---|---|
| Runtime | Node.js `>=18` per the manifest | Entry point, HTTP server and orchestration processes |
| Language | JavaScript ES modules, `type: module` | Backend and scripts use `import`/`export` |
| HTTP/API | `node:http`, built-in `fetch` | JSON API, static assets, Telegram Bot API, HashiCorp Vault |
| Process orchestration | `node:child_process`, Promises, IPC | Spawning CLIs/OpenSSH, stdin/stdout/stderr, cancel and wait |
| WebSocket | `ws` **8.23.0** | Terminal input/output, resize and state |
| PTY | `@lydell/node-pty` **1.2.0-beta.19** | Real interactive terminals, ConPTY on Windows; prebuilt for Windows, macOS and Linux (no C++ build tools) |
| Browser terminal | `@xterm/xterm` **6.0.0**, `@xterm/addon-fit` **0.11.0** | ANSI, keyboard, clipboard, pane fitting |
| Frontend | Plain HTML, CSS and JavaScript | Studio, task form, tabs, dialogs, responsive layout and UI state |
| Reports/graphs | Built-in Markdown renderer, SVG | Results, tables/code, media and step dependency graphs |
| Storage | JSON, Markdown and log files | Runs/teams, settings, queues, records and configuration |
| Encryption | `node:crypto`, AES-256-GCM, scrypt | SSH vault, temporary tokens and identifiers |
| System tools | OpenSSH, Git, shell, `tar` | SSH/SCP, worktree/diff/sync and folder downloads |
| Testing | `node:test`, `node:assert`, fake CLIs, headless browser | Unit, runner/gateway/gate integration and UI |

There is no build step. The server serves `ui/` directly; the source uses no React/Vue, Express, TypeScript, bundler, ORM or database server. Files hold the durable state; running agents, the scheduler and terminals still need the Node process alive.

## Running from source and choosing a project

Prepare Node.js/npm and at least one agent CLI installed and signed in. AI CLIs and native dependencies may have their own runtime requirements per version. You need OpenSSH for SSH, Git for worktrees/diff/clone/sync and `tar` for folder downloads. WSL/Git Bash are optional on Windows.

```sh
npm install
npm start
```

Open the address the server prints, by default `http://127.0.0.1:4317`. If the port is busy, the server tries the next one. Calling `ao ui` again for the same project finds the running gateway instead of starting a second orchestrator.

```sh
npm start -- --no-open
npm start -- --port 4320
```

`prestart` runs `scripts/ensure-deps.js`: it checks dependencies and runs `npm install` when they are missing. `ao ui` downloads the skill collections in the background on first start ([src/skill-library.js](src/skill-library.js)): a clone stores them in `./skills`, an npm install in `AO_HOME/skills-library`. Set `AO_SKIP_SKILLS=1` to skip that download.

The current folder when you call the entry point is the gateway's project. `npm start` in the source opens this repository itself. To work on another project, install with `npm install -g .`, change to the project folder and run `ao ui`; or call it by path:

```sh
node /path/to/agent-orchestrator/bin/ao.js ui
```

**Working folder** can change where a local task actually runs; task history is still stored with the gateway's project. Install/login commands for the CLIs are in [src/agents.js](src/agents.js). Provider sign-in uses the native terminal/browser, separate from Orchestrator's local profile.

## Architecture and flow

```mermaid
flowchart LR
  UI[Web UI] -->|HTTP JSON| HTTP[server.js]
  HTTP --> GW[gateway.js]
  BOT[Telegram Bot API] --> TG[telegram.js]
  TG --> GW
  GW --> TEAM[team.js: Lead and scheduler]
  GW --> RUN[runner.js]
  TEAM --> RUN
  CLI[ao run] --> RUN
  RUN --> AI[Claude / Codex / Gemini CLI]
  RUN --> DISK[Handoff, metadata, output, log]
  AI --> GATE[Command approval gate]
  GATE --> HTTP
  UI <-->|WebSocket| TERM[SSH / local terminal]
  TERM --> PTY[PTY worker process]
  PTY --> SHELL[OpenSSH / local shell]
```

### A single task

1. HTTP/Telegram passes the request to the gateway. The gateway accepts an allow-list of fields and checks the agent, settings, permissions, folders/servers and conversation state.
2. The runner picks the working directory/worktree/scratch folder, computes the effective permissions and registers folder access.
3. It writes `handoff.md`: goal, context, permissions/rules, files, skills, SSH scope and history when needed. It chooses native resume or replay according to the context mode.
4. It builds a non-interactive command, passes the handoff on stdin and spawns the CLI with a worker environment stripped of secrets.
5. It collects stdout/stderr, records the session ID, updates metadata, saves `log.txt` and the final result `output.md`, and snapshots changes before/after when possible.
6. The UI polls the API for updates. `activity.js` and `commands.js` read CLI/gate events rather than relying only on the agent's own report.

Tasks and approvals use HTTP polling; terminals use WebSocket. Not every UI update travels over WebSocket.

### A team

The Lead writes a JSON plan in read-only mode: at most 8 steps, assigned to at most 6 configured workers. Each step has an ID, goal, worker, access, files/servers and dependencies. The scheduler checks dependencies, the parallelism limit and conflicts before calling the runner.

A worker receives the results of the steps it depends on. Finally the Lead's synthesis summarizes what finished, what failed or was blocked, and what is still open. Workers do not delegate further; the orchestrator dispatches all work.

Within a team, a local write step is exclusive with conflicting local steps, read-only ones included; declaring different file lists does not make them run in parallel. Read-only steps, or steps on separate servers, can run concurrently under the scheduler. Independent tasks may overlap folders by default, with a warning, and the **Lock working folder** option reserves a folder exclusively.

### Talking to the CLIs

| Agent | Normal run | Native resume | Local command approval |
|---|---|---|---|
| Claude Code | `claude -p`, `stream-json` | `--resume <session_id>` | `PreToolUse` hook for Bash/PowerShell through `gate-client.js` |
| Codex | `codex exec`, JSON events, `-o` outfile | `codex exec ... resume <thread_id> -` | `codex-driver.js` drives app-server over JSON-RPC on stdio |
| Gemini CLI | `gemini -p`, `stream-json` | `--resume <session_id>` | No equivalent per-command approval adapter yet; the runner refuses configurations it cannot honor |

Codex app-server is also used to read models and usage. The source has a CLI entry point and an HTTP/WebSocket server; it does not provide a separate MCP server just because it uses the CLIs' MCP protocol/configuration internally.

## Source map

| Module | Responsibility |
|---|---|
| [bin/ao.js](bin/ao.js) | CLI entry point, opening the UI, run/approve, profile, session and export/import |
| [src/server.js](src/server.js) | HTTP routes, static assets, gateway/Telegram/gate/terminal lifecycle |
| [src/gateway.js](src/gateway.js) | Start/reply/queue/settings, input validation, permissions, folders, targets and session agents |
| [src/runner.js](src/runner.js) | Handoff, spawning CLIs, worktrees, timeouts, log/output and session metadata |
| [src/team.js](src/team.js) | Plan parser, scheduler, synthesis, stopping steps, retry/recover and worker side chat |
| [src/conversation-context.js](src/conversation-context.js) | Resume/recent, N turns, session checks and building resume commands |
| [src/turn-lineage.js](src/turn-lineage.js) | Context-source snapshots per attempt, finding the latest result and marking dependent turns out of date |
| [src/agents.js](src/agents.js), [src/agent-models.js](src/agent-models.js) | Preset/custom agents, CLI/login and model selection |
| [src/claude-catalog.js](src/claude-catalog.js), [src/reasoning.js](src/reasoning.js), [src/models.js](src/models.js), [src/info.js](src/info.js) | Catalogs, reasoning, model tests and usage |
| [src/policy.js](src/policy.js), [src/runtime.js](src/runtime.js) | Merging permissions/rules, the internal approval Symbol, worker environment and secret masking |
| [src/command-gate.js](src/command-gate.js), [src/gate-client.js](src/gate-client.js), [src/codex-driver.js](src/codex-driver.js) | Classifying/approving commands, SSH shim, Claude hook and Codex driver |
| [src/activity.js](src/activity.js), [src/commands.js](src/commands.js), [src/changes.js](src/changes.js) | Progress, executed commands and diff against the start of the run |
| [src/followups.js](src/followups.js), [src/preferences.js](src/preferences.js), [src/task-trash.js](src/task-trash.js) | Queues, saved setups, deleting/restoring history |
| [src/storage.js](src/storage.js), [src/workspace-locks.js](src/workspace-locks.js) | Temp-file/rename JSON writes, leases, overlap warnings and folder locks |
| [src/config.js](src/config.js), [src/auth.js](src/auth.js), [src/workspace.js](src/workspace.js) | Configuration, profile, reference folders and working folder |
| [src/session.js](src/session.js), [src/session-keys.js](src/session-keys.js), [src/setup.js](src/setup.js) | Per-task records, SESSION.md, sync, export/import and instruction files |
| [src/skills.js](src/skills.js), [src/skill-library.js](src/skill-library.js) | Loading skills into handoffs and the first skill download |
| [src/telegram.js](src/telegram.js) | Bot long polling, owner binding, inbox/outbox, duplicate-update protection and one-time approvals |
| [src/ssh-terminal.js](src/ssh-terminal.js), [src/ssh-pty-worker.js](src/ssh-pty-worker.js) | Sessions/WebSocket, PTY in its own process, replay/backpressure/cleanup |
| [src/ssh.js](src/ssh.js), [src/ssh-connect.js](src/ssh-connect.js), [src/ssh-hosts.js](src/ssh-hosts.js), [src/ssh-cwd.js](src/ssh-cwd.js) | OpenSSH, connection tests, inventory and OSC folder tracking |
| [src/ssh-files.js](src/ssh-files.js), [src/local-files.js](src/local-files.js), [src/local-session-files.js](src/local-session-files.js) | Local/remote files, attachments, media and upload/download/push |
| [src/ssh-session-agents.js](src/ssh-session-agents.js), [src/vault.js](src/vault.js) | Per-pane agents, credentials, local/HashiCorp Vault and askpass |
| [src/artifacts.js](src/artifacts.js) | Artifacts tab: listing, serving, deleting and opening files tasks produced |
| [src/windows-encoding.js](src/windows-encoding.js) | UTF-8 bootstrap and guidance on Windows |
| [ui/index.html](ui/index.html) | HTML/CSS and logic for tasks, setup, commands, approvals, media/sessions |
| [ui/studio.js](ui/studio.js), [ui/studio.css](ui/studio.css) | Studio shell, sidebar, tabs, responsive layout and themes |
| [ui/workspace.js](ui/workspace.js) | Markdown/SVG renderer and encoding recovery for displayed output |
| [ui/ssh-workspace.js](ui/ssh-workspace.js), [ui/ssh-workspace.css](ui/ssh-workspace.css) | xterm panes, split/grid, broadcast, Files and agent sidebar |
| [ui/artifacts.js](ui/artifacts.js), [ui/artifact-view.js](ui/artifact-view.js), [ui/artifact-float.js](ui/artifact-float.js) | Artifacts tab, the file viewer (Word/Excel/PowerPoint/HTML/Markdown/CSV…) and pop-out windows |
| [scripts/ensure-deps.js](scripts/ensure-deps.js), [scripts/import-skills.mjs](scripts/import-skills.mjs) | Prestart and skill download |
| [tests/](tests/), [tests/fixtures/](tests/fixtures/) | Tests and fake CLIs/protocols |

## Data and process lifecycle

### Default layout

```text
<project>/
  AGENTS.md, CLAUDE.md, GEMINI.md       # Instructions; existing files are never overwritten
  artifacts/<conversation>/            # Files tasks produce for you (Artifacts tab)
  .ao/
    SESSION.md                         # Readable record for people and agents
    ui-preferences.json                # Form settings and saved setups
    attachments/                       # Attached files
    users/<profile-id>/
      gateway.lock
      conversation-settings.json
      followups.json
      task-trash.json
      telegram.json
      runs/<run-id>/
        meta.json
        handoff.md
        output.md
        log.txt
        last-message.md                # When the CLI uses an outfile
        commands.json                  # When the command gate is used
      teams/<team-id>.json
      teams/<team-id>/                 # Artifacts, step chat, diff
      session/                         # Summary/state per task

<AO_HOME>/                             # Default ~/.agent-orchestrator
  config.json, agents.json, profile.json
  ssh-hosts/<profile-id>.json
  vault/<profile-id>.json
  telegram/                            # Config without the bot token
  directory-writers/                   # Local access/lock registry
  skills/, skills-library/, workspaces/, tmp/, sync/
```

Items only appear when the matching feature is used. Worktrees live under `.ao/worktrees/<run-id>` of the actual working directory, which can differ from the gateway's project. Legacy data may be in `.ao/runs`; in code use `runsDir(cwd)` rather than hard-coding this path.

If `sessionsDir` is set, run/team/session data and the files next to runs live in `<shared>/users/<profile-id>/<project-basename>/...`. Use distinct project folder names and a consistent profile ID across machines. Changing the profile ID does not move old data. Metadata/history files are plain text, not encrypted like the vault. Native CLI sessions and provider logins stay in each CLI's own storage.

### State, timeouts and recovery

- Runs have the states `running`, `done`, `failed`, `timeout`, `cancelled`, `paused`, `lost`. Teams add planning/awaiting/running/synthesizing/partial and a state per step.
- Settings, queues and results are on disk; the live scheduler/Promises/PTYs are in the process. A restart does not take over every process or remote operation.
- One gateway holds a lease per project. The lease records PID/host and tracks CLI children; the lock is not removed while the owner or a child is still running.
- Independent tasks get overlapping-folder warnings; only **Lock working folder** reserves a folder exclusively. Teams also have dependency scheduling and conflict checks. This is not a distributed lock between machines that sync files.
- The usual timeout is 20 minutes, Full access defaults to 60 minutes; remote steps have their own minimum. Time spent waiting for approval and the timeout of an approval request are handled separately.
- Stop/cancel does not roll back files, Git or server state; worktrees are not merged automatically. Recovery requires checking logs/diffs and processes still alive.
- Terminals keep replay in memory, up to 512 KiB per session, expiring after 10 minutes without a browser. Stopping the server closes terminals; reloading the browser is different from restarting the server.

### Security boundaries

The server binds to loopback and checks Host/Origin. The local profile only identifies data; it is not a cloud login or authentication for an Internet service. A terminal you type in uses your OS permissions, independently of task access.

The gateway accepts only valid input fields; JSON cannot grant `INTERNAL_APPROVAL`. Bot/Vault secrets are stripped from the worker environment and never appear in config or public responses. The SSH vault is encrypted with AES-256-GCM and an scrypt key; task metadata is not encrypted by default.

Normal Codex runs use the `read-only`/`workspace-write` sandbox. The `askCmd` path through app-server currently requires `approvalPolicy: untrusted` and `sandbox: danger-full-access`, routes decisions through the gate, and disables MCP/plugins/apps/computer/browser tools to limit paths around the gate. Command approval is not an independent OS sandbox built by Orchestrator. See [src/codex-driver.js](src/codex-driver.js) before changing this mechanism.

## Development and testing

### Adding or changing a feature

1. Read `AGENTS.md`, `.ao/SESSION.md` and the code of the flow involved.
2. Add/validate task fields in the gateway; never pass a raw HTTP/Telegram body to the runner. Durable settings must be updated in the form, preferences, conversation settings and queued follow-ups.
3. Let transports convert input/output; execution belongs in the runner/team/adapter. Resume uses a specific ID, checks agent/machine/folder and applies the current permissions.
4. Verify native CLI formats/protocols with fixtures. Custom commands do not automatically get session resume, command approval or the presets' sandbox.
5. Test behavior with fake CLIs/Telegram, a temporary `AO_HOME` and project, never real accounts. For the UI, check desktop/mobile, polling, scrolling, focus and escaping.
6. Document the final behavior in the README, including where data is stored, effects of restart/cancel and real limits.

### Running tests

```sh
npm test
node --test tests/conversation-context.test.js tests/windows-encoding.test.js
node --test tests/task-navigation-ui.test.js
```

`npm test` runs `node --test` and may discover tests inside downloaded skill collections. When diagnosing, separate the app's tests from external skills with an explicit file list:

```sh
# bash/zsh
node --test tests/*.test.js
```

```powershell
# PowerShell: independent of shell globbing
$projectTests = @(Get-ChildItem -LiteralPath .\tests -Filter '*.test.js' | ForEach-Object { $_.FullName })
node --test @projectTests
```

Tests cover runner/team, permissions/gate, settings/queue/retry/pause/recover, native context, fake Telegram, vault, SSH/files/PTY, UTF-8 and headless UI. UI tests use a detected Chrome/Edge/Chromium or `AO_TEST_BROWSER`; tests that depend on system tools may be skipped when those tools are missing. A skipped test does not mean the feature was verified on that machine.

### Skills and packaging

`skills/core/` holds the skills tracked in Git; other collections are downloaded according to [skills/sources.json](skills/sources.json). Your own skills go in `AO_HOME/skills/<name>/SKILL.md`. Mention `@skill-id` in the turn that should use it; at most 6 skills, 24,000 characters per skill and 60,000 characters in total per handoff. The importer keeps only skills whose license allows redistribution, records source/license in `SOURCE.md` and what it skipped in `SKIPPED.md`. See [skills/README.md](skills/README.md).

```sh
npm run skills:update
npm run skills:update -- <source-id>
npm pack
```

`npm pack` uses the manifest's `files` field; there is no frontend bundle. Check the package contents before distributing: the whole repository, tests and downloaded skill collections are not in the package. The application is MIT licensed; CLIs, providers and skills have their own terms.

Backend changes need an app restart once tasks/terminals have been checked. UI assets reload with a page refresh. Do not stop working processes just to refresh the UI.

### Internal API for reading the source

Routes under `/api`, JSON; no versioning promise like a public service.

| Route | Purpose |
|---|---|
| `GET /health`, `GET /state` | Health and UI snapshot |
| `POST /runs`, `POST /teams` | Create a task/team |
| `GET /runs/:id`, `GET /teams/:id` | Metadata/output and details |
| `POST /runs/:id/reply`, `POST /teams/:id/reply` | Follow-up |
| `GET/POST /runs/:id/settings`, `GET/POST /teams/:id/settings` | Settings for the next turn |
| `POST /runs/:id/queue`, `POST /teams/:id/queue` | Queued messages |
| `POST /teams/:id/steps/:step/stop` | Stop a step's worker |
| `POST /teams/:id/retry` | Retry a step (`stepId`) or a turn (`turn: true`) |
| `GET /runs/:id/commands`, `GET /teams/:id/commands` | Recorded commands/output |
| `/approvals`, `/task-trash`, `/preferences` | Approvals, history restore and saved setups |
| `/artifacts` | Files tasks produced: list, file, folder download, delete, open |
| `/ssh`, `/terminal`, `/vault`, `/secrets`, `/telegram` | Workspace and integrations |

Terminal WebSockets use `/api/ssh/sessions/:id/socket` or `/api/terminal/sessions/:id/socket` and check owner/origin and input messages. Do not change the bind address to expose the API and then treat it as a service with remote authentication.

The following sections describe the UI and individual features.

## Studio workspace

Use **Open tabs** or **History** below **Tasks** and **SSH**. Both lists use the same scroll area. Open tabs are available in both workspaces and remembered in the browser session. Closing a tab hides its view while work continues. Returning to **New task** keeps the unsent goal. **+ New** starts a fresh task.

Use **Theme** at the top right to choose **Night Owl**, **Sandstone**, **Midnight**, **Aubergine**, or the classic **Light/Dark** appearance. Night Owl replaces Porcelain and uses the saved Porcelain selection. Changes apply immediately and are remembered in this browser. The project path appears in the bottom status bar.

Use the title bar button, sidebar chevron or **Ctrl+B** to collapse the sidebar to navigation icons. On narrow screens the title bar button opens a drawer that closes when you choose a task. Use **Up/Down** to move between tabs and **Enter** to open the focused one. Drag the sidebar divider or focus it and use the arrow keys to resize it. Double-click restores the default width. The width is remembered locally.

**Conversation** shows replies and the latest result. **Progress** shows agent updates and any reasoning summaries the CLI supplies. Workflow, Conversation and Progress fit the available screen height on first load. Long content scrolls inside its own tab; the task header, turn cards and tab bar stay visible, with the reply box outside the scrolling conversation. Scroll positions survive tab switches and live updates. A running team opens in **Workflow**, with the step list or graph on the left and live commands on the right. Graph **Fit** uses both the available width and height; long step lists and zoomed graphs scroll within the workflow viewport. The live commands panel fills the left column's height and scrolls its command list internally; its header, filter and history shortcut stay visible. Full command history opens below both columns inside the Workflow tab. On narrow screens the panels stack within the available height. Standalone tasks have a **Commands** tab. When a step needs approval, it pulses together with the live commands panel. Use **View details** on a notification to open the requesting task and command.

A task can be popped out (**⧉ Pop out** in its header) into a small floating window that stays visible in every tab: drag it by the title bar, resize it from the corner and reply from it.

On Windows, agent handoffs specify UTF-8 console/pipeline setup and explicit `Get-Content -Encoding utf8` for project files. Local PowerShell terminals initialize these defaults inside their own process, and Python subprocesses default to UTF-8 unless configured otherwise. User profiles and system code pages are unchanged. **Live commands** and **Command history** recover reversible UTF-8 text that was misread as Windows-1252/Latin-1, including Vietnamese. A **UTF-8 display recovery** label offers **Original output** for comparison; stored output, raw logs and command text remain untouched. Recovery cannot restore characters already replaced by `?` or `�`.

## Navigation

**Setup** opens a window over the current workspace with **Agents**, **Skills**, **Sessions**, **Telegram**, **Credentials**, **Shortcuts**, **Command rules** and **Terminal colors**. Close it to return to the task or terminal you were using.

## Artifacts

**Artifacts** lists the files your tasks produced for you (reports, spreadsheets, documents, images, videos), one folder per conversation under `<project>/artifacts/`. Ask for one in a task, for example "summarise the results in an Excel file".

- **Preview in the browser:** images (SVG included), video, audio, PDF, Markdown (formatted, with **Show source**), JSON/JSONL, CSV/TSV as a table, HTML (rendered in a sandbox with no scripts, with **Show source**), plain text and source code, plus a simplified text-and-tables view of Word (`.docx`), Excel (`.xlsx`/`.xlsm`, one tab per sheet) and PowerPoint (`.pptx`, slides and notes). Older `.doc`/`.xls`/`.ppt` files open with **Open with default app**.
- **Pop out:** open one or many files in floating windows that stay visible in every tab: **⧉** on a file row, **⧉ Pop out** in the preview, on a folder (the files it shows) or on a selection of files. Up to 8 windows; they reopen after a page reload.
- **Download**, **Download all** (folder), **Open** with the computer's default app, **Show in folder** and **Delete**.

## This computer (local terminal)

**SSH** lists **This computer** as the first card, above your SSH hosts: click it for the default shell, or a shell chip (PowerShell, Ubuntu (WSL), Git Bash, Command Prompt). Local panes and SSH panes mix freely: split columns/rows and 4/6/8-pane grids, **Broadcast**, **Fullscreen**, **Files** and the **✦ Ask** agent all work the same way. Older `#terminal` links open SSH with a local shell.

A pane header has: name (click to switch shell or host), **Files**, **+** (open beside), **✦ Ask** (agent panel, closed by default), **Copy**, **Paste**, **A− / A+**, **⫽** split, **↻** restart/reconnect and **×**.

Drag SSH host cards to change their order (or focus a card and press **Alt+↑ / Alt+↓**). The order is saved for your profile on the server.

- Shells are detected on the server: **PowerShell**, every installed **WSL** distribution (for example *Ubuntu (WSL)*), **Git Bash** and **Command Prompt** on Windows; the login shell, bash and zsh elsewhere. Pick one under **This computer** in the host list, from **+ New** in the toolbar (which also lists saved SSH hosts and *Add SSH host…*), or from a pane's host menu / **+**. The browser only sends a shell id from that list, never a program path, arguments or environment.
- A WSL pane is a real Linux shell (its own `apt`, `vim`, `/home`); it starts in the project folder through `/mnt/<drive>/…`. PowerShell does not translate Linux commands: `ls`, `cat`, `rm` are PowerShell aliases with different options, and Git for Windows' `vim`, `grep`, `sed` are added to that pane's PATH only.
- New panes start in the project folder passed to `ao ui`. Commands use your OS account permissions, independently of task access settings.
- **Files** on a local pane browses this computer's disk, downloads files (folders as `.tar.gz` using the system `tar`), uploads without overwriting unless you confirm, and pushes a file to an HTTP URL.
- **✦ Ask** on a local pane runs your Claude/Codex/Gemini CLI on this computer in the project folder, with the same modes as SSH panes (Auto, Ask before changes, Plan then approve, Discuss only).
- Local and SSH sessions share a limit of 24 live sessions per user. Sessions without a browser connection expire after 10 minutes and count toward the limit until then; closing Orchestrator ends them. `AO_LOCAL_SHELL=off` disables local shells, or set it to a shell executable to add it as the default.

## SSH Workspace

Open **SSH** and click **Connect** to start an interactive terminal inside the application.

- Up to 24 live sessions per user and up to 8 panes on screen (single, split, 4-, 6- and 8-pane grids; the layout grows as you open sessions), tabs, draggable dividers and font controls.
- **Broadcast**: open the recipient bar, select at least two connected sessions, then click **Start broadcast**. Typing, Enter, control keys and paste in a selected terminal go to the selected group, including selected tabs outside the current layout. Unselected terminals stay independent. Amber headers and SYNC tabs identify recipients. Changing recipients, closing/disconnecting a selected session, or reloading the page stops broadcast; new sessions are not added automatically.
- Keys work like a desktop console: **Ctrl+C** interrupts the running command, **Ctrl+Shift+C** copies (selecting with the mouse also copies), **Ctrl+Shift+V** / **Shift+Insert** / right-click paste. While a terminal has focus, every other Ctrl combination goes to the terminal, not the page (Ctrl+A for screen/readline, Ctrl+digits, Ctrl+Shift+letters…); **Ctrl+= / Ctrl+- / Ctrl+0** change the terminal font size and Ctrl+/ sends `^_`. Only DevTools (Ctrl+Shift+I/J) and AltGr characters stay with the browser. Browsers reserve Ctrl+W/T/N/Tab for themselves. In **Fullscreen** (Edge/Chrome keyboard lock; hold Esc to leave) they become workspace shortcuts: **Ctrl+T** opens a new session to the focused host, **Ctrl+Tab / Ctrl+Shift+Tab** focus the next / previous session, **Ctrl+W** closes the focused session and focuses the one beside it. Outside fullscreen the browser asks before closing a page with live sessions. All shortcuts can be changed in **Setup › Shortcuts**.
- **Ctrl+Shift+D** (or ⫽ on a pane) splits: another session to the same host opens beside it. Plain Ctrl+D stays EOF/logout for the shell. One session always fills the workspace. **Fullscreen** is a focus mode with only the terminals (tabs appear when a session is off-screen). The left menu («) and the host list collapse; both are remembered.
- **Files** on a pane browses the server, follows the terminal folder, downloads files (folders as `.tar.gz`), uploads (button or drag and drop; never overwrites without asking) and **pushes** a file to an HTTP URL (PUT/POST, optional headers) from this computer, so the server needs no internet access. Everything uses the existing SSH login and standard tools (`ls`, `cat`, `tar`, `wc`); nothing is installed remotely. To follow the folder, the backend installs a transient shell hook after login (bash `PROMPT_COMMAND` / zsh `precmd`) that reports the folder with OSC 7. Setup echo is captured before it reaches the terminal or replay history, with no guessed cursor-row erasing; typing during setup waits until it finishes. No remote files are created. Turn it off with *Follow terminal folder*. For sessions where you typed the password, Files asks for it once and keeps it in memory until the session closes; the subscription agent uses it too.
- When an SSH connection ends (logout, failed login, Ctrl+C at the password prompt), the pane stays open in a **local shell** on this computer, in your home folder, like MobaXterm: type `ssh user@host` to go on, or run local commands; `exit` closes the pane. Windows uses PowerShell (pwsh if installed), other systems `$SHELL -l`. Set `AO_LOCAL_SHELL` to another shell, or `AO_LOCAL_SHELL=off` to end the pane instead.
- The pane title is a **host switcher**: pick another host from the dropdown and the pane reconnects to it in place.
- A failed login says why (wrong password, refused, host key, timeout…). **Ctrl+C** at an ssh password prompt cancels the attempt; **Enter** (or Ctrl+C) on an ended session connects again in the same pane.
- Password and key authentication use OpenSSH. Verify the host fingerprint in the embedded terminal on the first connection. Saved credentials require an unlocked encrypted vault; adding a connection or typing credentials in the terminal does not require a vault.
- **Edit → Log in as** picks who logs in: type the password in the terminal, a saved login from **Credentials**, or a host-specific user + password/key.

### Credentials

The **Credentials** page is the one place for logins: a user with its password or key, saved once and chosen for any host or task. Secrets live in the encrypted local vault (default) or, optionally, HashiCorp Vault. Rotating a saved password updates every host that uses it. The user of a saved login cannot change; add a new login instead.

### Agent in each SSH pane

Each SSH session opens its own agent sidebar; **✦ Ask** in the pane header shows or hides it. It uses the Claude Code, Codex or Gemini CLI configured and signed in on the **Agents** page, through your subscription. Choose an agent/model and chat beside the terminal, as in an IDE. The CLI runs on this computer and uses a prepared SSH configuration for that session's server. Nothing is installed on the server. **Tasks / Agent team** remains the place for general work and checks across multiple servers.

The model dropdown shows friendly names from the agent's native model catalog when available (Codex/Claude), plus its configured default. **Default** follows the agent's current setting. Use **↻** to refresh choices; switching agents loads the corresponding model list and a refresh retains your selected model.

For Codex, **Reasoning** lists the levels advertised by the selected model (for example Low/Light, Medium, High, and higher levels where supported). **Default (CLI/model)** leaves the setting to Codex configuration, or the model default when unset; it is not hard-coded to Medium. The dropdown shows the CLI setting and model default when metadata provides them. An explicit choice overrides reasoning for that turn and is retained for follow-ups, plan approval and page reloads within that SSH session. Other agents show the control as unavailable until supported by their adapter.

- **Act on this server** allows commands and file changes for your request. **Plan, then ask for approval** runs a discussion/plan first and waits for **Approve and run** or **Skip**. **Discuss only** has no command access. Agent-level permission limits still apply.
- Conversations, selected models and activity belong to their own session and survive a page reload while the app server stays running. **Stop** cancels the current agent run; **New** starts a fresh conversation. Closing a session or falling back to a local shell cancels its agent. Different sessions can run agents concurrently in separate local scratch folders.
- The working-folder field follows terminal OSC 7 reports. You can enter a remote path explicitly, or click **⌂** to follow the terminal again. Files and Agent share the right-hand area; their toolbar buttons switch between them.
- Authentication uses saved credentials (unlocked vault) or this computer's SSH keys. If you typed the password directly into the terminal, expand **SSH password for this session…** and enter it once; it is kept in memory and shared with Files, never added to chat or handoff packets. Each run gets revocable askpass access for its server. The terminal's shell variables, sudo state and running programs are independent.
- Connection metadata is stored per local profile in `AO_HOME/ssh-hosts/<profile>.json` (default `~/.agent-orchestrator/ssh-hosts/`). The hosts found in this computer's SSH files (`~/.ssh/config`, `known_hosts`, shell history) are copied once on first use. Later changes to SSH files do not change your inventory. **Import** explicitly adds selected suggestions.
- **Delete** removes the application connection and its saved credentials, without editing SSH config, known_hosts, private keys or the remote server. If the vault is locked, encrypted credentials are removed after unlocking. Active terminals stay open until closed.
- Reloading the page reattaches to sessions while the app server is running. Detached sessions are closed after 10 minutes; stopping the server closes them immediately. Terminal history is kept in memory only (512 KiB per session).

OpenSSH must be installed and available as `ssh` on `PATH`. Agent CLI sign-in still uses its own native terminal window.

## Conversation settings

Standalone tasks show earlier turns as collapsed question previews above the current turn. Click a preview (or focus it and press Enter/Space) to reopen its full question and answer. Open turns stay open during live updates; opening a task or starting a follow-up collapses earlier turns again. This only changes the display; saved history is retained.

A team's turns are cards laid out horizontally that scroll when they exceed the width; the selected card is highlighted. Each card has **Retry turn N**, which plans and reruns only that turn's question, with the saved settings and the agents' current permissions. The new attempt is added at the end of the history; later turns keep their results and do not rerun automatically even if they inherited from the retried turn. Finish or stop the active turn before retrying.

Each turn stores `contextSources`, the result attempts it used as context. When a source gets a newer finished attempt (`done`/`partial`), turns that used the old one are marked **Out of date** on their card and in Workflow/Graph, with a link to the new result and a recommendation to **Retry turn N**. The warning propagates through stale context sources; it does not change completion state, edit results or start runs. A running or failed retry does not replace a source result that is still usable. For older history without snapshots, the relationship is inferred from the history at the time the turn was created.

When you retry an out-of-date turn, its handoff takes the newest version of exactly the context sources that turn inherited. Other turns still need their own retry. A new follow-up uses the current results within the chosen context mode/N; it resumes natively only if the previous session covers exactly those sources, otherwise it rebuilds the context so it neither keeps stale data nor misses sources. `continues` only orders attempt history; it is not an edge that reruns downstream turns.

In Workflow's List or Graph, **Stop** on a running worker step cancels only that worker. Independent steps continue; steps depending on its result are blocked. Once the turn finishes, **Retry** on a step reruns that step and its affected dependencies using the existing plan.

**Conversation context** defaults to **Keep conversation — resume CLI session**. Claude, Codex (including command approval through app-server) and Gemini follow-ups resume their explicit saved session ID, retaining the CLI's conversation and tool history. Current access, rules, model, folders, servers and command approvals are applied for each turn. Team planning and synthesis continue the Lead's session; new worker steps get independent sessions. The CLI can still compact context automatically according to its own settings. Collapsing questions in the UI works independently in either context mode.

Choose **Save tokens — send recent questions and results** to start a fresh CLI session for each follow-up with a limited handoff. **Maximum earlier turns** defaults to **12** and can be edited from **1 to 100**. Each included question and result is limited to 4,000 characters; automatic memory for this task is omitted. Explicit context, attachments and any earlier tasks you selected remain available. This reduces the history sent to the CLI; actual token savings depend on the workload and provider caching. The complete saved UI history remains available.

Context mode and the turn limit are retained in saved setups and **Settings for next turn**, including queued follow-ups. Switching from recent mode back to Keep conversation restores the full saved question/result history into a fresh native session, then resumes it on later turns. Old tasks without a saved CLI session, custom CLIs, changes of agent/machine/working folder, and side questions to a still-running worker also use full saved question/result replay. Run details say when this fallback is used; it cannot reconstruct tool events that were never saved by Orchestrator. A known native session that the CLI cannot load reports an error rather than silently retrying work in another session. Native session files stay in the CLI's local storage and are not included in task exports.

**Saved setups (optional)** stores reusable configuration in `.ao/ui-preferences.json`: single/team, agent/model/reasoning, task access, rules, parallelism, how the team works, context mode and history limit. It does not store the goal, context text, files, reference folders or SSH targets. **Save current setup…** shows a preview; saving under an existing name updates it. **Delete saved setup** removes the setup and keeps the form and task history. The most recently used configuration is remembered separately from named setups.

**How the team should work** is a separate planning preference shown in Team mode. **Let the lead decide** is the default and requires no selection. **Work, then review** asks for implementation followed by a review step; **Analyze independently, then compare** asks for independent investigation followed by comparison. These choices do not start a task or replace the agents, access or server targets you selected.

**Delete task** in the list or conversation moves the whole conversation and its turns to **Deleted tasks**, including worker history for a team. Stop a running task first. Its project files, branches and remote changes remain intact. **Deleted tasks → Restore** puts the history back; canceled queued follow-ups do not restart. Deletion records are stored in `task-trash.json` alongside the selected task storage (local or shared); run history remains available for restoration.

In a task conversation, **Settings for next turn** reopens the task form. Update access, rules, reference folders, agent/model or team roster, workflow/parallelism, context, files and selected SSH servers, then **Save and return**. The optional Goal becomes your next message draft. History is retained; follow-ups, including queued messages, load the latest saved conversation settings when they start. A running turn or approved plan keeps its own settings. Conversation settings survive restarting the app.

**Working folder** chooses where a local single agent or team actually runs. Add a project using **Browse this computer…**, then select that reference folder as the working folder. Runs and conversations are stored with the app project. Select the specific project folders you need and keep unrelated reference folders read-only. Write tasks require edit access to their chosen folder. A local working folder cannot be combined with selected SSH servers.

By default, separate tasks can run at the same time, including in the same folder. If their working folders or writable references overlap, the task that starts editing later shows **Overlapping writable folders** with the shared path and the other task's name when available. Within one team's shared checkout, local steps follow their dependencies and serialize writes.

Select **Lock working folder** beside the folder picker to reserve that local folder for a task while it runs. Orchestrator blocks other tasks whose working or reference folders overlap the locked path, including read-only tasks, and identifies the task holding the lock. If a task is already using the folder, you can retry the lock when that task finishes. The lock releases when the task ends, pauses, or waits for plan approval. Resuming or approving checks the folder again. The lock coordinates Orchestrator tasks on this computer.

General task agents receive current SSH Workspace connection metadata, so “available SSH” refers to that saved list. **Run on servers** and **Reference folders** appear first in the task configuration, including **Settings for next turn**. Tick multiple servers directly, filter by name/address/user, or use **Select shown**; **Clear selection** removes all selected targets. Choose a login for each selected server. Inventory alone provides context; prepared SSH configurations cover only selected servers, and each team worker receives only its assigned subset. These general tasks do not inherit a terminal's password, sudo state or working directory. The per-session Agent sidebar uses its own session's target, shared login and remote working-folder selection as described above.

## Installation

The tool runs on each user's own machine; there is no server and no sign-in. It needs Node.js 18 or later. No C++ build tools are needed: terminals use `@lydell/node-pty`, which ships prebuilt binaries for Windows, macOS and Linux (x64, arm64).

```sh
npm install -g ao-orchestrator
cd /path/to/your/project
ao ui
```

On first start, `ao ui` downloads the public skills in the background into `~/.agent-orchestrator/skills-library` (needs `git`); the app opens right away and the Skills page fills in when the download finishes. Set `AO_SKIP_SKILLS=1` to skip it, `AO_SKILLS_DIR` to store them elsewhere. All data (tasks, configuration, saved passwords, artifacts) stays on the user's machine: `~/.agent-orchestrator`, and `.ao/` and `artifacts/` in the project folder.

Other ways:

```sh
# from source (clone): skills are downloaded into ./skills
npm install && npm start

# from a file: run `npm pack` in this folder and send the .tgz to the user
npm install -g ./ao-orchestrator-0.1.2.tgz
```

## Three steps

1. **Open the dashboard** in your project folder: `ao`
2. **Add an agent**: go to **Setup › Agents**, click **Install** then **Sign in**. A terminal opens and the browser shows the sign-in page (Google for Gemini, ChatGPT for Codex, Claude for Claude Code). Then click **Refresh**.
3. **Assign work**: open **Tasks**, type a goal, pick an agent or a team (Lead + workers).

Running `npm start` or `ao ui` again opens the existing UI if Orchestrator is already running for the same project. Add `--no-open` to only print the address (`npm start -- --no-open`).

## Commands

| Command | What it does |
|---|---|
| `ao` / `ao ui` | Local Web UI (127.0.0.1:4317) |
| `ao run codex "review src/" -f src/a.js [--model name] [--access write] [--rule ask,opsNoApply] [--isolate]` | Assign work from the terminal |
| `ao approve <run_id>` | Approve the plan of a "plan first" run |
| `ao session` / `ao session refresh` / `ao session push` / `ao session pull` | Session record: print it, let the AI update it, push / pull it through git |
| `ao export` / `ao import <file>` / `ao sessions [folder]` | Move session data to another machine by file or shared folder |
| `ao profile [name] [--id id]` | Show / change the local profile |
| `ao agents` | Agent status |
| `ao init` | Create `AGENTS.md` + `CLAUDE.md` + `GEMINI.md` (shared context) |

## Pages in the UI

- **Tasks**: give a goal to an agent or a team; follow the Lead → workers → synthesis graph, tool activity and results. The chat box stays at the bottom for follow-ups; turns of one conversation are grouped as one entry in the list.
- **Sessions**: the AI-written session record (tasks, subtasks, errors, vulnerabilities, unfinished work), with update, push, pull, export and import.
- **Agents**: status, linked account (email, plan) and usage.
  - *Through Orchestrator*: turns, time and tokens of work assigned with this tool in the open project.
  - *Claude · on this machine*: tokens over 5 hours / today / 7 days, computed from the session logs in `~/.claude/projects` (including direct Claude Code use).
  - *Codex*: % of the 5-hour and weekly windows, tokens today / 7 days, asked directly from the Codex CLI (`codex app-server`), matching ChatGPT's usage page.
  - *Claude*: the CLI only reports quota state and reset time (recorded after each Claude run), not a percentage. The percentage is only visible with `/usage` in Claude Code or on claude.ai.
  - Gemini does not expose its quota to other programs.
  - **Refresh** in the corner of the *Usage* panel asks the CLI again and rescans tokens immediately (skipping the 30-second / 2-minute cache); **Check again** at the top of the page does this for every agent.
- **SSH / Inventory**: hosts you configured or connected to, merged from `~/.ssh/config`, `~/.ssh/known_hosts` and the `ssh` history of PowerShell/bash/zsh (to know the user). Filtering, copying the command and opening SSH in a terminal.
- **Artifacts**: files tasks produced, with preview and pop-out (see [Artifacts](#artifacts)).

Data is shown locally on 127.0.0.1. If Telegram is enabled, the goals, plans, progress and results of Telegram conversations are sent through the Telegram Bot API; syncing sessions through git is a separate option.

## Choosing models, and Team mode

**Model.** Each run uses: the model chosen on the task → otherwise the agent's *default model* (set on the agent card in Agents) → otherwise the CLI's own choice. The model field has suggestions, but any model name can be typed:

- **Codex** has a command that lists models (`codex app-server` → `model/list`), so the list comes straight from your account.
- **Claude Code**: reads the CLI's `initialize` metadata directly, the same source as `supportedModels()` in the Agent SDK. Shows both aliases (like `fable`) and the exact IDs the CLI returns (like `claude-fable-5-2`), with the CLI version and the list's source. **Refresh models** bypasses the cache. This query sends no inference prompt; old logs/settings are only a fallback when the CLI returns no metadata, and the UI says when the fallback is used. The CLI's list does not prove you can actually use each model.
- **Gemini**: type the name.

**Suggestions are only names — click "Test" to know whether a model really works.** *Test* runs exactly the command the tool would use for a task, with a tiny question, in a temporary folder (the project is not touched), then reports: whether it works, how long it took, and **which model actually answered**. *Test all* runs every suggested model in turn — one call per model, counted against your quota, so it asks first. Results are saved in `~/.agent-orchestrator/model-tests.json` and shown in the suggestions.

Two common findings from this test:

- **An alias points to an older model than you think.** For example on one machine: `opus` → `claude-opus-4-8`, while typing `claude-opus-5` ran Opus 5. Use the full model name to be sure.
- **An old CLI cannot run a new model**: the error `Claude Code 2.1.158 does not support this model; version 2.1.280 or newer is required`. Click **Update CLI** on the agent card and test again.

For Claude, "which model answered" comes from the answer message itself in `stream-json`. `modelUsage` is not used because Claude Code also calls a helper model (haiku) for background work, so it always lists at least two models. In an agent's command, `{model}` is where `<flag> <model>` is inserted.

**Team — the Lead splits the work.** In the task form choose **Agent team**, then:

- **Lead**: any agent + model (for example Codex with a strong model). The Lead plans and synthesizes.
- **Workers**: up to 6 rows of agent + model (the same agent with different models is fine, for example Codex with a light model).
- **Max parallel**: how many subtasks run at once.

What happens: the Lead reads the project and returns a plan (at most 8 subtasks, each naming its worker, access level and dependencies) → the tool runs subtasks in parallel in dependency order, and a later step receives the results of the steps it depends on → the Lead receives all results and writes the final answer. Each step is a normal run; click it to see its handoff, result and log.

The graph shows which steps can run in parallel and which receive each other's results. The activity panel shows up to 16 handoff/tool events; the raw log is collapsed in its own panel (30 or 200 lines) and loads fully from the server. Tool events are recognized from Claude stream-json and Codex text/JSON; other CLIs still have the raw log when no events are recognized. All handoffs go through the orchestrator; workers do not call or assign work to each other.

When it is done, type a request in the follow-up box and send it (or Ctrl+Enter). The team starts a new plan → execute → synthesize round, keeping the roster, models, permission ceiling and the context of earlier turns. A single task continues with the same agent and worktree if any. While it runs you can write a draft or queue additional messages. Drafts survive switching items or reloading the page in the same browser session. If some steps fail, the team shows **Partial** and keeps the results it has so you can continue.

Common actions:

- **Retry:** on a failed/blocked step, rerun it together with its unfinished dependencies and the steps that need its new result. Runs and results of successful steps are kept; the Lead does not replan everything. The retry stays in the same conversation.
- **Queue a message:** while running or waiting for approval. Messages are saved on disk and clearly marked pending/applied/not applied; they start only after the current turn. At most 5 pending messages per conversation. If the previous turn failed, was cancelled or lost, pending messages are not applied automatically so you can check first. Pending messages can be discarded.
- **How the team works:** by default the Lead decides; you can choose work-then-review or analyze-independently-then-compare. **Saved setups** stores and deletes named agent/model/permission configurations in `.ao/ui-preferences.json`; you can skip it. Choosing a setup only fills the form, it does not run a task.
- **Results and diff:** reports render Markdown, tables and code. **Changed files** compares the working tree with the start of the run and does not mix in changes that existed before. Sizes are limited; tasks running concurrently outside the team can contribute changes. Git is needed for the diff; binary/large files only show information within the scan limit.
- **Graph:** turn on Graph to see nodes and dependency edges; animated edges show the step receiving work. Click a node to open its run. The list is the more compact choice on mobile. The activity panel prioritizes each agent's latest activity, with handoff history collapsed below.

A real example is in `examples/agent-collaboration/`: Codex wrote `task-summary.mjs`, Claude wrote 8 tests in parallel, and Codex received both reports, reviewed and ran the tests. Rerun it with `node --test examples/agent-collaboration/task-summary.test.mjs`. It is standalone and uses no AI account when you only run the existing tests.

Run `npm test` to check the API, permissions, conversation history, handoffs, log downloads and the model-listing protocol with fake CLIs in a temporary folder, without real AI accounts.

- The access level chosen in the form is the **ceiling** for every subtask; each agent's own rules still apply.
- With "Plan first" enabled (on the task, or on the agent of the Lead or of any worker), the tool stops after the Lead's plan and waits for you to click **Approve and run**.
- Within a team, the scheduler serializes local write steps with conflicting local steps. Between independent tasks, overlapping folders only raise a warning by default; use **Lock working folder** when you need exclusive access. There are no per-file locks or distributed locks between machines.
- Orchestration runs inside the UI process: closing the tool midway stops the team (marked "Lost"); finished steps can still be viewed.

## Permissions and rules

Two separate axes, do not mix them up:

- **Access** — the access level the adapter requests through the CLI's flags and the scope in the handoff. How much is actually blocked depends on the CLI/sandbox/adapter; it is not an OS sandbox built by Orchestrator. Each task has exactly one level.
- **Rules** — extra constraints *within* that access level. Rules marked ● are translated into the CLI's deny flags (really blocked); the others go into the handoff as mandatory instructions.

Example: "Full access" lets the agent run shell commands; the rule "No service restarts" forbids `systemctl`, `docker stop`… while other commands still run.

| Access | Meaning |
|---|---|
| `read` Read-only | Read and analyze. No file edits, no commands that change anything (default) |
| `write` Read + edit files | Create and edit project files; no shell commands that change the system |
| `full` Full access | Edit files and run shell commands under your account |

They are set in two places: **on the agent** (Agents page — applies to every task for that agent; *Per task* means not locked) and **on the task** (the task form, or the `access` / `rules` parameters). The agent setting wins: an access level set on the agent overrides the task's, and rules enabled on the agent cannot be turned off by the task.

**Codex on Windows:** when running with the `workspace-write` sandbox, **This computer** only opens read access. Write access applies to the project folder and to specific subfolders marked **Writable**, for example `D:/freelance`. The tool never passes a drive root (`C:/`, `D:/`…) as a writable root, because Windows may refuse to set ACLs on a drive root, making every command fail with `setup refresh had errors` before it runs. The actual scope is written in Notes and in the handoff; the tool does not raise permissions or disable the sandbox on its own.

**Installing software on the machine after approval:** use **This computer — Writable + Full access + Approve system-changing commands**. The whole-machine scope is kept in this mode; Codex goes through the approval driver to ask about each system-changing command, instead of making all of drive C a writable root. At Read/Write level, `askCmd` is only a saved choice for Full mode and does not enable command approval; the UI shows **Needs Full**.

Saved permission and runtime settings of a conversation also apply when you **Retry** an old turn or step; the original question and kept results do not change. If no new settings were saved, Retry keeps the old turn's configuration. For a Full task with command approval, data-changing steps go through the approval channel even if the Lead wrote Write; Read review steps stay read-only. A worker that reports `partial` or `blocked` is not marked Done just because the CLI exited with code 0.

**Applying settings to a running turn:** open **Task settings** and choose **Save & apply now**. The app checks the configuration first, asks the agent to stop, waits for the old process to end, then continues the same turn with the new model, reasoning, permissions and reference folders. History and finished team steps are kept; the running step continues from the worker's history. This is an interrupt-and-continue, so a command in progress may be cut off and changes already made are not undone. Plan/command approval still applies; enabling plan approval asks for approval again before execution.

**Save for next turn** still only saves for the next turn. For a team, changing the number/kind of agents, servers or SSH logins, the working folder or the workflow needs this choice, because the current plan is tied to those settings. If the task ended just before Apply, the app only saves the configuration and does not rerun. If the agent cannot be stopped within the wait time, the app reports an error and does not start a replacement agent; you can Apply again once the state is Paused. Pressing Stop during Apply cancels the continuation. After updating backend code, restart Orchestrator to get new endpoints; reload the UI to see the buttons.

**Administrator commands on Windows:** the agent uses `ao-admin --file <script.ps1>` or `ao-admin --encoded-command <UTF-8-base64>`; simple commands can use `ao-admin --command "<PowerShell script>"`. The app captures the script content before asking for approval and shows the exact command and working folder with an **Administrator** label. Click **Approve → Windows UAC** and the app opens the Windows UAC prompt; after you accept it on the machine, the app runs the command elevated and returns stdout, stderr and exit code to the agent. Each Administrator command is approved separately and is not part of **Approve all**. Declining UAC, cancelling the task or timing out returns the matching result; accepting UAC late does not rerun a cancelled command. Normal commands and the app itself still run under the current account. This is for local tasks with the settings above, not for SSH. Turn on **Approval alerts** to get web notifications for approval requests, Administrator ones included.

Check the bridge on Windows with `node scripts/check-windows-uac.mjs`: it only reads Administrator rights and checks Unicode/stdout/stderr/exit code; it installs nothing and changes no settings. The script deliberately returns exit code 7 from the child process; the Node check returns 0 when it receives the expected results.

A sandbox setup error in a command's output marks the run **Failed**, even if the CLI exits with code 0. Older runs/teams wrongly recorded as **Done** are re-checked from their logs when read; reports and history are kept.

### Built-in rules

**Way of working**

| Rule | Meaning |
|---|---|
| `ask` Approve the plan first | The agent runs read-only and returns a plan; it only runs again with real access after you click **Approve and run** (or `ao approve <run_id>`). An orchestrating agent cannot approve on its own |
| `runbook` Record every command run | The final report must list all commands and their results, so they can be verified and rerun |

**General safety**

| Rule | Meaning |
|---|---|
| `noDelete` No deleting ● | No deleting, moving or renaming files; no destructive commands |
| `noGit` No commit / push ● | No changes to git history or remotes |
| `scopeFiles` Only edit listed files | Do not touch files outside the "Related files" list |
| `noInstall` No installing ● | No installing, upgrading or removing packages or software |

**Infrastructure / Ops** — the standard set when an agent touches servers, clusters or cloud

| Rule | Meaning |
|---|---|
| `opsNoApply` No infrastructure changes ● | Status can be read, but `terraform/terragrunt/pulumi apply|destroy`, `kubectl apply|delete|scale|patch|drain`, `helm install|upgrade|uninstall`, `ansible-playbook` and write commands of aws/gcloud/az are forbidden |
| `opsPlanFirst` Dry-run first | Every change must come with the output of `terraform plan`, `kubectl --dry-run=server`, `helm diff`, `ansible --check` |
| `opsNoProd` Stay away from production | Verify and report the active environment before doing anything; stop if it is production or cannot be determined |
| `opsNoRestart` No service restarts ● | No restarting, stopping, reloading or failing over running services or containers |
| `opsNoSecrets` Do not touch secrets ● | No reading, printing, copying or editing secrets / keys / credentials; mask values in reports |
| `opsBackupFirst` Back up before changing | Save the old state and write down how to restore it before every change |

### Writing your own rules

**Rules → + Write a rule** (in both the task form and the agent card). Each rule has:

- **Name** and **short description** — shown on the chip and on hover.
- **Instruction to the agent** — text written for the agent, inserted into the "Mandatory rules" section of the handoff.
- **Forbidden commands** (optional) — one *command prefix* per line, for example `kubectl delete`. The tool translates it to `--disallowedTools "Bash(kubectl delete*)"` for Claude Code. Only letters, digits, `. _ / -` and spaces between words are accepted; any shell character is rejected.

Rules are stored in `AO_HOME/config.json`, shared by every project on the machine, and can be chosen in the UI or with `ao run --rule`.

**What really blocks.** A rule's deny patterns are translated to `--disallowedTools` when the adapter supports it, currently Claude Code. For other adapters those rules are mainly instructions in the handoff. `askCmd` is a separate mechanism with a gate for supported execution paths; it does not mean every rule is hard-blocked.

**Full access depends on the adapter.** Claude uses the CLI's permission mode; normal Codex exec uses `workspace-write` with network access. The Codex app-server path with `askCmd` has a different sandbox/approval configuration, described under security boundaries. The Gemini preset has no separate `full` command, so it falls back to the `write` command with `auto_edit`; it never enables `yolo` on its own. Editing a custom command can completely change the scope and approval behavior; check the actual adapter.

## Two frequently asked options

**Work on a separate branch** uses a Git worktree and the branch `ao/<run-id>` for local tasks with write access. By default the agent edits the chosen working folder; with this option it edits a separate worktree folder. It needs a valid Git repository; if creating the worktree fails, the runner stops before editing the working folder rather than silently running in place. Changes are not merged back automatically. For SSH tasks, this option does not apply to the remote filesystem.

**Project convention files** — `AGENTS.md` at the project root, with `CLAUDE.md` and `GEMINI.md` pointing to it. **The tool creates them on the first task of each project**, and they travel with the session package to other machines (imported only when that machine has none, never overwritten). The *Create project convention files* button and `ao init` are only for when you deleted them and want them back. These are files **the CLIs read themselves on every run** — not an invention of this tool: Codex reads `AGENTS.md`, Claude Code reads `CLAUDE.md`, Gemini reads `GEMINI.md`. Write your project conventions there once (architecture, build/test commands, code style, what not to touch) and every agent knows them, without pasting them into Context each time. Existing files are kept as they are.

## Reference folders

A task is not limited to the open project folder. In the task form, **Reference folders** points the agent at other folders — a shared library, an old project as a model, documentation, or a cloned repository.

Add a folder with **Add folder…**, two kinds:

- **A folder already on this computer** — enter an absolute path. The tool does nothing to it beyond what the agent does.
- **Clone from git** — enter the repository address (and branch if needed). The tool makes a shallow clone (`--depth 1 --single-branch`) into `~/.agent-orchestrator/workspaces/<id>`, using the machine's `git` and existing credentials; it stores no password or token. **Pull** runs `git pull --ff-only` and refuses if the folder has uncommitted changes.

Each folder in a task has two states; click the chip to switch:

| State | Meaning |
|---|---|
| **read-only** (default) | The agent reads, greps and consults it; the handoff says "do not change anything in it" |
| **writable** | The agent may edit files in it. Needs "Read + edit files" access or higher |

The mechanism is the CLI's own flags, not just an instruction:

- **Claude Code**: `--add-dir <path>` for each folder — Claude needs this flag to **read** folders outside the project.
- **Codex**: `--add-dir <path>`, but this flag only opens **write** access, so the tool only adds it for folders marked writable; Codex's sandbox already allows reading.
- **Gemini**: `--include-directories a,b` (not yet tested because the test machine has no Gemini).

Saved folders are shared by every project and can be chosen in **Agent team** mode too (for the Lead and every worker). A folder deleted from disk after being added shows as "missing" and the task refuses to run instead of breaking midway. Removing a folder from the list does not delete files; only folders the tool cloned itself offer to delete the files too.

## Tasks that run on SSH servers

Ops work is often not on your machine: log in to server A to run commands, log in to server C to run others. At the top of the task form, **Run on servers** lets you tick several servers at once: up to 8 for a single agent, 32 for a team. There is a filter and **Select shown** to select the visible servers; each server has its own **login**: the server's default login, or an entry from **Credentials** (that entry's user + password/key). **Reference folders** is right below for choosing folders. Then:

- The tool builds a **temporary ssh config file** with HostName, User, Port and IdentityFile for each server, gives each a short alias, and tells the agent to use exactly one command form: `ssh -F "<config>" <alias> "<command>"` (and `scp -F …` to copy files).
- **Passwords and passphrases are neither in the config file nor on the command line**: ssh asks through `SSH_ASKPASS` with a temporary token; the tool reads ssh's prompt to know which server it is for and returns that server's secret. The token expires with the task's maximum run time.
- Keys stored in the vault are written to temporary files only you can read (restricted with `icacls` on Windows) and deleted after the task ends.
- `StrictHostKeyChecking yes` for every server: **a server you never connected to is refused**; the tool never accepts an unknown host key on its own. Connect once from the **SSH** tab to confirm the host key first. Servers without a saved secret get `BatchMode yes`, so a failure is reported immediately instead of hanging for typed input.
- The handoff also says: only work on the listed servers, do not add `-i` or `StrictHostKeyChecking=no`, remote commands must be non-interactive, and stop and report on "Host key verification failed" or "Permission denied".
- Selecting SSH servers switches access to **Full access** (the agent must be able to run `ssh`), so also enable the **Infrastructure / Ops** rules — for example *No service restarts* or *Stay away from production*.
- The SSH vault must be unlocked for saved keys and passwords to be used; if it is locked, the form says so right away.

### A team working on many servers

In **Agent team** mode, choose up to 32 servers (one login each) and **Full access**. For example a Claude Lead + 3 Codex workers setting up infrastructure on 10 servers:

- The Lead receives the server list as `H1…H10` and splits the servers between steps, for example 4/3/3 for 3 workers. At most 16 servers per step.
- Each worker only receives the SSH config and askpass token for **its own step's servers** and cannot see the others.
- Steps on **non-overlapping sets of servers run in parallel** (within the team's *max parallel*). Two steps sharing a server run one after the other. Server steps run in their own scratch folder. Steps that edit local files in the same team run one after the other.
- Server steps run for at most 60 minutes (or `AO_TIMEOUT_MIN` if larger). The team view shows each step's servers; *Team settings* lists all of them.

## Local profile and CLI sign-in

Opening `ao` uses the machine's local profile; no Orchestrator cloud account is needed. The profile separates data; it is not a protection for a public API. Signing in to Claude/Codex/Gemini and unlocking the SSH vault are separate steps.

- **Local profile**: the first run creates a profile from the OS username (`AO_HOME/profile.json`), used to separate data in `.ao/users/<id>/runs` or `<shared>/users/<id>/<project>/runs`. See it with `ao profile`.
- **Two machines sharing one session folder** (Drive, OneDrive) must use the same profile ID: `ao profile --id <id>` on the second machine. Changing the ID does not move the old ID's data. With session packages (file or git) the IDs do not need to match.
- **Older versions with accounts**: the profile keeps the ID of the signed-in account, so saved sessions and the vault are still found. The old account password is the vault password.
- **The SSH vault** has its own unlock password; SSH passwords/passphrases and provider sign-ins belong to their own mechanisms. `src/auth.js` currently manages the local profile.

## SSH vault

The vault is an **encrypted store of login details on the machine running Orchestrator**, not a server password. There are three different fields:

| Field | Used for |
|---|---|
| Vault password | Unlocks the store so the app can save or fetch SSH details; set once, entered again after the app server restarts |
| SSH login password | The user's password on the server, used when you choose password login |
| Key passphrase | Decrypts an encrypted private key; leave empty if the key has none |

In the host settings, choose **SSH password** to use only a password, **SSH key** to use only a key, or **Auto** to use a key and/or a password. You can save a key, its passphrase and an SSH password for one host; the server decides whether it requires both. A password is tried before default keys when no specific key is chosen, to avoid trying too many keys before the password prompt.

After saving, click **Test** on the host row to see host key, user/password/key, DNS, timeout or refused-connection errors. The test only runs `exit 0` after signing in. If the host is not in known_hosts yet, connect from the **SSH** tab, compare the fingerprint with the server's administrator and confirm in the terminal; the first time, type the password/passphrase in the terminal. After that the app uses the saved details. A changed host key is never accepted automatically.

You do not need the vault to open SSH with your existing configuration and type the password in the terminal. The vault is needed when you want the app to **remember and use** login details. An empty vault is saved right away; a damaged vault file is never overwritten automatically.

In **Credentials** (or the host's **Edit** in **Inventory**): choose an SSH key, enter the key's passphrase and the SSH login password. The first time, the tool asks you to set a **vault password**; each profile has its own vault.

- **Encryption**: the whole store (hosts, keys, passwords) is encrypted with AES-256-GCM using a key derived from the vault password. The decryption key only lives in the server's memory after you unlock the vault; after a server restart, enter the vault password again. SSH passwords are never sent back to the UI.
- **Keys**: point to a key file on the machine, or tick "Copy the key into the encrypted store" so the key travels with the vault to other machines.
- **When connecting**: ssh runs with the right key; passwords and passphrases are fetched by ssh through `SSH_ASKPASS` with a one-time token that expires after 2 minutes. Keys in the store are written to temporary files only you can read and deleted after 2 minutes. The tool never confirms an unknown server's host key for you — the first connection to a new server must be confirmed by you.
- **Location**: `~/.agent-orchestrator/vault/<id>.json`; if a shared session folder is set, the store is at `<that folder>/users/<id>/ssh-vault.json` so it follows you. The (encrypted) store file is then synced to the cloud by Drive/OneDrive; its safety equals the strength of the vault password. The vault is **not** part of session packages and is never pushed to git.
- Changing the vault password is not supported yet; forgetting it means losing the vault and re-entering keys.

### Storing SSH secrets in HashiCorp Vault

In **Credentials** → change the storage → choose *HashiCorp Vault*, enter the address, the KV v2 mount (default `secret`) and the prefix (default `agent-orchestrator`). Then connect with a token or a username + password (`userpass` auth).

- Each person's secrets are in one secret: `<mount>/<prefix>/users/<id>/ssh-hosts`. The tool only calls `auth/token/lookup-self`, `auth/userpass/login/<name>` and reads/writes that secret.
- The Vault token is kept only in server memory, never written to disk. Reconnect after restarting the tool. `VAULT_ADDR` / `VAULT_TOKEN` can be set in the environment beforehand.
- Minimal policy per person (replace `<id>` with their ID, for example `jane-example`):

  ```hcl
  path "secret/data/agent-orchestrator/users/<id>/*" { capabilities = ["create", "read", "update"] }
  ```

- Use `https://`. For an internal CA, set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` before starting the tool. The tool warns if the address is `http://` and not localhost.
- **Copy local store to Vault** moves hosts saved in the local store over; data in the old place is not deleted.
- This integration has only been tested against a simulated KV v2 API, not a real Vault — try it on a Vault dev server before relying on it.

## Session record: another machine still understands the context

Each piece of assigned work is a folder of files (`meta.json`, `handoff.md`, `output.md`) stored on the machine, in the project. On top of that the tool keeps a **session record** per project, in two layers:

1. **An AI-written summary**: overview, where things stand, the main tasks and each agent's subtasks, errors, security vulnerabilities, unfinished work with next steps, decisions made, important files, next steps.
2. **Raw data**: every run and every team (handoff + result). This part is built straight from the files, so it is always complete even if the AI summary misses something.

**Automatic updates.** While the UI is open and all work has finished, an agent reads the new runs and rewrites the summary (including work assigned from the command line). Each update is one agent call, counted against that agent's subscription quota; choose a cheap agent and model in **Sessions → Settings**, or turn off automatic updates and click **Update now** when needed. The record-keeping agent always runs read-only. Without the UI open, use `ao session refresh`.

**Every agent gets the context automatically.** The record (up to about 14,000 characters, plus runs not yet summarized) is included in the handoff of every new task. A readable version is at `.ao/SESSION.md`. When "continuing" a run, the tool also rebuilds that run's whole exchange.

**Moving to another machine** — three ways, all merge rather than overwrite (runs that already exist are skipped, the newer summary wins):

- **Git** (over the internet): in **Sessions → Settings** enter the address of a private repository, then click **Push**; on the other machine set the same address and click **Pull** (`ao session push` / `ao session pull`). Automatic push after each update can be enabled. Each project is a folder in the repository, named after the project folder, containing `session.json` (the full package) and `SESSION.md`. The tool calls `git` with the machine's existing git credentials and stores no password or token; addresses containing a password are refused.
- **JSON file**: **Export sessions (.json)** / **Import & merge (.json)** (`ao export`, `ao import <file.json>`). JSON is the only format for moving/restoring sessions. Import merges by stable IDs: new turns are added to the same conversation, existing runs/teams are updated if the incoming copy is newer, and an older copy never overwrites a newer one. Two independent lines of work are both kept without duplicating the original task. Sessions running or paused on the current machine are protected from imports. When two copies have the same age but conflicting content and the newer cannot be determined, the local copy is kept. **Download report (.md)** is only a readable report, not a session package to import.
- **A single task**: open the task and click **Export task (.json)** at the top, or choose the task in **Sessions** and click the same button on its record. The file contains every turn of that conversation, its summary if any, handoffs and results; a team task includes the Lead, the workers and side questions to workers. Choosing an old turn still exports the whole conversation. Tasks without a summary can be exported too. The package does not include other tasks' records or the project's overall summary; import it with **Import & merge (.json)** as usual. CLI: `ao export task.json --task run:<id>` or `ao export task.json --task team:<id>`.
- **Shared folder**: `ao sessions "G:\My Drive\ao-sessions"` — point at a folder synced by Drive / OneDrive / Dropbox and set the same folder on the other machine (the profile ID must match). `ao sessions --local` goes back to storing in the project.
- **HTTP file store**: in **Sessions → Periodic file sync**, set an endpoint compatible with `v put/get` (for example `https://sync.example.com/api/store`), the same JSON name on every machine, a master key **K** and a separate admin password **VP**. Enable periodic sync (every 10 seconds by default), or click **Sync now**. The app calls HTTP directly and does not download or run `v.sh`. Each sync reads the remote copies, merges them into this machine and publishes the merged copy. Each machine also keeps its own file under `<file-name>.devices/` so concurrent uploads do not lose each other's contributions; the shared JSON file can still be fetched with `v get <file-name>`. This is periodic sync, not real-time state over WebSocket.

HTTP sync is off by default; when off, no remote data is sent or received and manual JSON/Git still work. K/VP stay in server memory until a restart or **Disable & forget credentials**, and are never in the config, exports or the worker environment. They can be provided through the environment variables `AO_SYNC_MASTER_KEY` and `AO_SYNC_PASSWORD` when you run it yourself. After a restart, if you do not use environment variables, enter both again in the UI to continue syncing. The data sent is the task/session package, like Export JSON; it does not include project source code, installers, models or the SSH password vault.

**Secret masking.** Before exporting or pushing, the tool replaces strings that look like private keys, tokens (`sk-…`, `ghp_…`, `AKIA…`…), `password: "…"` and `SECRET_VARIABLE=…` with a masked marker. This is pattern-based filtering and cannot catch everything: session packages contain conversations about your code, so only push them to private repositories. Data on the machine is not modified.

Limits: a new machine still needs the tool installed and each CLI installed and signed in. Project source code is not in the session package — the machines sync code through the project's own git. The summary is AI-written and may be wrong or incomplete; the raw data and files on disk are the source of truth.

## How context is passed

Each piece of work has a **handoff packet**: goal, context, small files embedded when appropriate, constraints, expected result, permissions/rules, skills and SSH scope. It is in `runsDir(cwd)/<run-id>/handoff.md`; the default is currently `.ao/users/<profile-id>/runs/...`, and `.ao/runs/...` is the legacy path. The result is in `output.md`, the raw log in `log.txt`.

- **Follow-ups** (`continueRun` internally, `ao run --continue` on the CLI): by default resume the exact session ID, keeping the history the CLI still stores. Recent mode opens a new session with at most N truncated questions/results. See Conversation settings for limits, compaction and full replay fallback.
- **Isolation** (`isolate`, only when editing files in a git repository): the worker works in its own git worktree + branch `ao/<id>`.
- **No delegation loops**: the runner increments `AO_DEPTH`, checks `AO_MAX_DEPTH` and tells workers not to orchestrate further. The source does not currently provide a separate `delegate` MCP tool.
- **Modes**: the default is `access: read`; editing files needs effective `write`/`full` access. `mode: write` is only a compatibility input in the runner, not the only choice for every transport.

## Adding another agent

UI → **Setup › Agents** → **Add agent**, or edit `~/.agent-orchestrator/agents.json`. An agent is any CLI that runs non-interactively and takes its prompt on stdin:

```json
{ "agents": [{
  "id": "qwen", "name": "Qwen Code",
  "cmd": { "read": "qwen -p \"Follow the handoff packet above.\"", "write": "qwen -y -p \"Follow the handoff packet above.\"" },
  "install": "npm install -g @qwen-code/qwen-code", "login": "qwen"
}] }
```

`{outfile}` in the command (optional) = the file where the CLI writes its final answer. Use the same `id` as a preset (`claude`, `codex`, `gemini`) to override its command, for example to add `--model`.

## Environment variables

| Variable | Meaning |
|---|---|
| `AO_HOME` | Configuration/profile store, default `~/.agent-orchestrator` |
| `AO_PORT` | UI port, default 4317 |
| `AO_SESSIONS_DIR` | Overrides the shared session folder |
| `AO_TIMEOUT_MIN` | Run timeout; default 20 minutes, Full access 60 minutes; remote steps have their own policy |
| `AO_APPROVAL_TIMEOUT_MIN` | Timeout while waiting for one command approval, default 20 minutes |
| `AO_LOCAL_SHELL` | `off` disables local/fallback shells, or the local executable to use |
| `AO_SKIP_SKILLS` | Skip the background skill download on first start |
| `AO_SKILLS_DIR` | Where downloaded skills are stored |
| `AO_TELEGRAM_BOT_TOKEN` | Bot token given to the process, never saved in the config |
| `AO_SYNC_MASTER_KEY`, `AO_SYNC_PASSWORD` | Credentials for HTTP file-store sync |
| `VAULT_ADDR`, `VAULT_TOKEN` | HashiCorp Vault address/token, if configured |
| `AO_TEST_BROWSER` | Headless browser executable for UI tests |

`AO_DEPTH`, `AO_MAX_DEPTH`, `AO_RUN_ID`, `AO_GATE_URL` and the askpass variables are internal mechanisms; do not use them to fake approvals. Python on Windows defaults to `PYTHONIOENCODING=utf-8`, `PYTHONUTF8=1` unless configured otherwise. Telegram/Vault tokens and variables of the parent Claude session are stripped from the worker environment.

## Notes

- Runs count against each CLI's subscription quota.
- Only the official CLIs are used; the tool does not use sign-in tokens to call APIs. For Codex, it decodes the claims of `id_token` in `~/.codex/auth.json` to show the email and plan name.
- CLI flags/protocols change between versions. When something fails, check the raw log, the CLI version and the adapter; an old version list is no guarantee of compatibility on every machine.

## Telegram and the local gateway

Run `ao ui --no-open` (or `npm start` in the source). The **Telegram** page connects one bot to **one user**, in private chat only. The UI still only listens on `127.0.0.1`; no Internet port or tunnel is needed.

1. Create a bot with [@BotFather](https://t.me/BotFather) and enter the token on the Telegram page.
2. Send `/start` to the bot, click **Find my user ID**, then choose your own account. The app never grants access to whoever messages first.
3. Choose the agent and access, then click **Save and connect**. The agent's CLI must be installed and signed in on the machine running the gateway.
4. Send goals to the bot. Use `/status`, `/cancel`, `/new`, `/agent codex [model]`, `/team claude codex` or `/help`.

**The token** is kept only in server memory; it is never written to the config, session packages or returned by the API/UI. After a restart, enter the token again; to reconnect automatically, set `AO_TELEGRAM_BOT_TOKEN` in the process environment before starting and save the connection settings once. The token-free configuration is in `~/.agent-orchestrator/telegram/`; offsets, received messages, pending notifications and conversation links are in the project's user data folder, next to `runs`.

**Permissions:** Telegram is read-only by default. File-edit mode plans first and waits for approval bound to the user/chat and the plan's fingerprint, valid for 30 minutes and single-use. Single write tasks use their own worktree and need a valid repository; if creating it fails, the task stops. The branch `ao/<run-id>` is not merged automatically. Teams write directly to the working folder under the scheduler. Between independent tasks the overlap warning and the Lock working folder option still apply; folders are not exclusively locked by default. Custom adapters need suitable permission settings.

**Network loss/restart:** received messages are saved before the offset is confirmed; request IDs prevent duplicate tasks when updates are received again. Queues and notifications are saved on disk; network/429 errors are retried with backoff. A notification may be sent twice if the process dies right after Telegram accepted it but before the confirmation was saved; tasks are never rerun for this reason. A bot that uses a webhook or is polled by another application reports an error, and that application's configuration is not deleted.

**Recovering work:** an interrupted team has a **Recover plan** button. The system checks the saved results, keeps finished steps and waits for approval before running the rest. If there is no complete plan yet, create a new task. If an old CLI is still running, stop it before recovering. An interrupted single task needs its log/diff checked before continuing; write operations are never replayed automatically.

The gateway is shared by the HTTP UI and Telegram and accepts input through an allow-list of fields. Internal fields such as `approvedFrom`, `role`, `cwd` and orchestration identifiers are never taken from requests. The direct CLI still uses the runner and the shared write locks. One project has one running gateway; several projects can each have their own gateway, but a Telegram bot can only be polled by one process.

Limits of this version: no groups/topics, no image/voice/file input, no scheduling, no automatic worktree merge, no OS-level sandbox and no automatic recovery of every external operation. `/cancel` stops the process and clears the queue; it does not undo changes the agent already made. Telegram/Vault tokens from the environment are removed from the worker environment; data sent through Telegram is filtered for secrets by pattern, which does not replace controlling what a task contains.

Testing: `npm test` includes runner/gateway integration tests with fake CLIs, a fake Telegram transport, one-time approvals, duplicate-update protection, recovery after the orchestration process really exits, and queue recovery.
