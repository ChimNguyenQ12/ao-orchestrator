# Agent Orchestrator (`ao`)

Ứng dụng local điều phối Claude Code, Codex và Gemini CLI qua Web UI, dòng lệnh, Telegram, SSH Workspace và terminal local. Có thể dùng một agent hoặc team gồm Lead/workers, theo dõi lệnh, duyệt thay đổi, hỏi tiếp và giữ lịch sử theo dự án.

Agent chạy bằng CLI chính thức đã cài và đăng nhập trên máy. Orchestrator không yêu cầu API key riêng để điều phối các CLI này; quyền dùng model, hạn mức và cách tính phí phụ thuộc tài khoản/provider của CLI. Giao diện hiện dùng tiếng Anh; tên nút được giữ nguyên trong tài liệu để dễ đối chiếu.

## Đọc tài liệu này

Phần đầu mô tả cách source được xây dựng và vận hành; các phần sau hướng dẫn từng tính năng của giao diện.

- [Tech stack](#tech-stack)
- [Chạy source và chọn dự án](#chạy-source-và-chọn-dự-án)
- [Kiến trúc và luồng xử lý](#kiến-trúc-và-luồng-xử-lý)
- [Bản đồ mã nguồn](#bản-đồ-mã-nguồn)
- [Dữ liệu và vòng đời tiến trình](#dữ-liệu-và-vòng-đời-tiến-trình)
- [Hướng dẫn phát triển và kiểm thử](#hướng-dẫn-phát-triển-và-kiểm-thử)
- [Studio workspace](#studio-workspace), [SSH Workspace](#ssh-workspace), [Conversation settings](#conversation-settings)
- [Quyền và quy tắc](#quyền-và-quy-tắc), [Két SSH](#két-ssh), [Telegram và gateway cục bộ](#telegram-và-gateway-cục-bộ)
- [Context được truyền thế nào](#context-được-truyền-thế-nào), [Biến môi trường](#biến-môi-trường)

## Tech stack

Phiên bản dưới đây lấy từ [package.json](package.json), không phải phiên bản CLI AI cài trên máy.

| Lớp | Công nghệ | Cách dùng trong source |
|---|---|---|
| Runtime | Node.js `>=18` theo manifest | Chạy entrypoint, HTTP server và các tiến trình điều phối |
| Ngôn ngữ | JavaScript ES modules, `type: module` | Backend và script dùng `import`/`export` |
| HTTP/API | `node:http`, `fetch` tích hợp | API JSON, static assets, Telegram Bot API, HashiCorp Vault |
| Điều phối tiến trình | `node:child_process`, Promise, IPC | Spawn CLI/OpenSSH, stdin/stdout/stderr, hủy và chờ kết quả |
| WebSocket | `ws` **8.23.0** | Truyền input/output, resize và trạng thái terminal |
| PTY | `@lydell/node-pty` **1.2.0-beta.19** | Terminal tương tác thật, ConPTY trên Windows; có sẵn bản build cho Windows, macOS, Linux (không cần công cụ build C++) |
| Terminal trình duyệt | `@xterm/xterm` **6.0.0**, `@xterm/addon-fit` **0.11.0** | ANSI, bàn phím, clipboard, fit kích thước pane |
| Frontend | HTML, CSS, JavaScript thuần | Studio, task form, tab, dialog, responsive layout và trạng thái UI |
| Báo cáo/đồ thị | Markdown renderer nội bộ, SVG | Kết quả, bảng/code, media và đồ thị phụ thuộc step |
| Lưu trữ | JSON, Markdown, file log trên filesystem | Run/team, settings, hàng đợi, record và cấu hình |
| Mã hóa | `node:crypto`, AES-256-GCM, scrypt | Vault SSH, token tạm và định danh |
| Công cụ hệ thống | OpenSSH, Git, shell, `tar` | SSH/SCP, worktree/diff/sync và tải thư mục |
| Kiểm thử | `node:test`, `node:assert`, CLI giả lập, browser headless | Unit, tích hợp runner/gateway/gate và UI |

Không có bước build. Server phục vụ trực tiếp `ui/`; source không dùng React/Vue, Express, TypeScript, bundler, ORM hay database server. File lưu trạng thái bền vững; các agent đang chạy, scheduler và terminal vẫn cần tiến trình Node sống.

## Chạy source và chọn dự án

Chuẩn bị Node.js/npm và ít nhất một CLI agent đã cài/đăng nhập. CLI AI và dependency native có thể có yêu cầu runtime riêng theo phiên bản. Cần OpenSSH cho SSH, Git cho worktree/diff/clone/sync, `tar` để tải thư mục. WSL/Git Bash là tùy chọn trên Windows.

```sh
npm install
npm start
```

Mở địa chỉ server in ra, mặc định `http://127.0.0.1:4317`. Nếu cổng bận, server thử cổng kế tiếp. Gọi lại `ao ui` cho cùng dự án sẽ tìm gateway hiện có thay vì tạo bộ điều phối thứ hai.

```sh
npm start -- --no-open
npm start -- --port 4320
```

`prestart` chạy `scripts/ensure-deps.js`: kiểm tra dependency và gọi `npm install` khi thiếu. `ao ui` tải collection skill trong nền ở lần chạy đầu ([src/skill-library.js](src/skill-library.js)): bản clone lưu vào `./skills`, bản cài từ npm lưu vào `AO_HOME/skills-library`. Đặt `AO_SKIP_SKILLS=1` để bỏ lần tải nền đó.

Thư mục hiện tại khi gọi entrypoint là dự án của gateway. `npm start` trong source mở chính repo này. Để làm dự án khác, cài `npm install -g .`, chuyển sang thư mục dự án rồi chạy `ao ui`; hoặc gọi bằng đường dẫn:

```sh
node /path/to/agent-orchestrator/bin/ao.js ui
```

**Working folder** có thể đổi nơi task local thực sự chạy; lịch sử task vẫn lưu theo project của gateway. Lệnh install/login của các CLI nằm trong [src/agents.js](src/agents.js). Đăng nhập provider dùng terminal/trình duyệt native, tách với profile local của Orchestrator.

## Kiến trúc và luồng xử lý

```mermaid
flowchart LR
  UI[Web UI] -->|HTTP JSON| HTTP[server.js]
  HTTP --> GW[gateway.js]
  BOT[Telegram Bot API] --> TG[telegram.js]
  TG --> GW
  GW --> TEAM[team.js: Lead và scheduler]
  GW --> RUN[runner.js]
  TEAM --> RUN
  CLI[ao run] --> RUN
  RUN --> AI[Claude / Codex / Gemini CLI]
  RUN --> DISK[Handoff, metadata, output, log]
  AI --> GATE[Command approval gate]
  GATE --> HTTP
  UI <-->|WebSocket| TERM[SSH / local terminal]
  TERM --> PTY[PTY worker process]
  PTY --> SHELL[OpenSSH / shell local]
```

### Một task đơn

1. HTTP/Telegram chuyển yêu cầu vào gateway. Gateway dùng danh sách trường cho phép, kiểm tra agent, settings, quyền, thư mục/server và trạng thái conversation.
2. Runner chọn working directory/worktree/scratch folder, tính quyền hiệu lực và đăng ký truy cập thư mục.
3. Tạo `handoff.md`: Goal, context, quyền/rules, file, skill, phạm vi SSH và lịch sử nếu cần. Chọn native resume hoặc replay theo context mode.
4. Dựng lệnh non-interactive, truyền handoff qua stdin và spawn CLI với môi trường worker đã lọc bí mật.
5. Thu stdout/stderr, ghi nhận session ID, cập nhật metadata, lưu `log.txt` và kết quả cuối `output.md`; chụp thay đổi trước/sau nếu có thể.
6. UI polling API để cập nhật. `activity.js` và `commands.js` đọc sự kiện CLI/gate, không chỉ dựa vào báo cáo agent tự kể.

Task và approval dùng HTTP polling; terminal dùng WebSocket. Không phải mọi cập nhật giao diện đều truyền bằng WebSocket.

### Một team

Lead lập kế hoạch JSON trong chế độ chỉ đọc, tối đa 8 step, giao cho tối đa 6 worker đã cấu hình. Mỗi step có ID, Goal, worker, access, file/server và dependencies. Scheduler kiểm tra phụ thuộc, giới hạn song song và xung đột trước khi gọi runner.

Worker nhận kết quả của các step mà nó phụ thuộc. Sau cùng Lead synthesis tổng hợp phần đã xong, lỗi/bị chặn và việc còn mở. Workers không tự giao việc tiếp; chương trình điều phối chịu trách nhiệm dispatch.

Trong cùng team, bước ghi local độc quyền với bước local xung đột, kể cả bước chỉ đọc; khai báo khác danh sách file không tự làm chúng chạy song song. Các bước chỉ đọc hoặc trên server tách biệt có thể chạy đồng thời theo scheduler. Task độc lập mặc định có thể chồng lấn thư mục, có cảnh báo và tùy chọn **Lock working folder** để giữ độc quyền.

### Giao tiếp với CLI

| Agent | Lần chạy thông thường | Native resume | Duyệt lệnh local |
|---|---|---|---|
| Claude Code | `claude -p`, `stream-json` | `--resume <session_id>` | Hook `PreToolUse` Bash/PowerShell qua `gate-client.js` |
| Codex | `codex exec`, JSON events, outfile `-o` | `codex exec ... resume <thread_id> -` | `codex-driver.js` điều khiển app-server bằng JSON-RPC trên stdio |
| Gemini CLI | `gemini -p`, `stream-json` | `--resume <session_id>` | Chưa có adapter duyệt từng lệnh local tương đương; runner từ chối cấu hình không đáp ứng được |

Codex app-server còn được dùng để lấy model/usage. Source này hiện có entrypoint CLI và HTTP/WebSocket server; không cung cấp một MCP server riêng chỉ vì bên trong có sử dụng giao thức/cấu hình MCP của CLI.

## Bản đồ mã nguồn

| Module | Trách nhiệm |
|---|---|
| [bin/ao.js](bin/ao.js) | Entry point CLI, mở UI, run/approve, profile, session và export/import |
| [src/server.js](src/server.js) | HTTP routes, static assets, vòng đời gateway/Telegram/gate/terminal |
| [src/gateway.js](src/gateway.js) | Start/reply/queue/settings, validate input, quyền, thư mục, targets và session agent |
| [src/runner.js](src/runner.js) | Handoff, spawn CLI, worktree, timeout, log/output và session metadata |
| [src/team.js](src/team.js) | Plan parser, scheduler, synthesis, stop step, retry/recover và worker side chat |
| [src/conversation-context.js](src/conversation-context.js) | Resume/recent, N lượt, kiểm tra session và dựng lệnh resume |
| [src/turn-lineage.js](src/turn-lineage.js) | Snapshot nguồn context theo attempt, tìm kết quả mới nhất và đánh dấu turn phụ thuộc bị out of date |
| [src/agents.js](src/agents.js), [src/agent-models.js](src/agent-models.js) | Agent preset/custom, CLI/login và lựa chọn model |
| [src/claude-catalog.js](src/claude-catalog.js), [src/reasoning.js](src/reasoning.js), [src/models.js](src/models.js), [src/info.js](src/info.js) | Catalog, reasoning, phép thử model và usage |
| [src/policy.js](src/policy.js), [src/runtime.js](src/runtime.js) | Hợp nhất quyền/rules, Symbol internal approval, worker environment và che bí mật |
| [src/command-gate.js](src/command-gate.js), [src/gate-client.js](src/gate-client.js), [src/codex-driver.js](src/codex-driver.js) | Phân loại/duyệt lệnh, SSH shim, Claude hook và Codex driver |
| [src/activity.js](src/activity.js), [src/commands.js](src/commands.js), [src/changes.js](src/changes.js) | Tiến độ, lệnh thực thi và diff so với lúc bắt đầu run |
| [src/followups.js](src/followups.js), [src/preferences.js](src/preferences.js), [src/task-trash.js](src/task-trash.js) | Hàng đợi, saved setups, xóa/khôi phục lịch sử |
| [src/storage.js](src/storage.js), [src/workspace-locks.js](src/workspace-locks.js) | JSON file tạm/rename, lease, cảnh báo chồng lấn và khóa folder |
| [src/config.js](src/config.js), [src/auth.js](src/auth.js), [src/workspace.js](src/workspace.js) | Cấu hình, profile, reference folders và working folder |
| [src/session.js](src/session.js), [src/session-keys.js](src/session-keys.js), [src/setup.js](src/setup.js) | Record theo task, SESSION.md, sync, export/import và file chỉ dẫn |
| [src/telegram.js](src/telegram.js) | Bot long polling, owner binding, inbox/outbox, chống update trùng và duyệt một lần |
| [src/ssh-terminal.js](src/ssh-terminal.js), [src/ssh-pty-worker.js](src/ssh-pty-worker.js) | Session/WebSocket, PTY riêng tiến trình, replay/backpressure/cleanup |
| [src/ssh.js](src/ssh.js), [src/ssh-connect.js](src/ssh-connect.js), [src/ssh-hosts.js](src/ssh-hosts.js), [src/ssh-cwd.js](src/ssh-cwd.js) | OpenSSH, kiểm tra kết nối, inventory và OSC theo dõi thư mục |
| [src/ssh-files.js](src/ssh-files.js), [src/local-files.js](src/local-files.js), [src/local-session-files.js](src/local-session-files.js) | Files local/remote, attachment, media và upload/download/push |
| [src/ssh-session-agents.js](src/ssh-session-agents.js), [src/vault.js](src/vault.js) | Agent theo pane, credentials, local/HashiCorp Vault và askpass |
| [src/windows-encoding.js](src/windows-encoding.js), [src/skills.js](src/skills.js) | Bootstrap/hướng dẫn UTF-8 và nạp skill vào handoff |
| [ui/index.html](ui/index.html) | HTML/CSS và logic task, setup, commands, approval, media/session |
| [ui/studio.js](ui/studio.js), [ui/studio.css](ui/studio.css) | Studio shell, sidebar, tab, responsive và theme |
| [ui/workspace.js](ui/workspace.js) | Markdown/SVG renderer và phục hồi encoding cho output hiển thị |
| [ui/ssh-workspace.js](ui/ssh-workspace.js), [ui/ssh-workspace.css](ui/ssh-workspace.css) | xterm panes, split/grid, broadcast, Files và agent sidebar |
| [scripts/ensure-deps.js](scripts/ensure-deps.js), [scripts/import-skills.mjs](scripts/import-skills.mjs) | Prestart và tải skill |
| [tests/](tests/), [tests/fixtures/](tests/fixtures/) | Kiểm thử và CLI/protocol giả lập |

## Dữ liệu và vòng đời tiến trình

### Bố cục mặc định

```text
<project>/
  AGENTS.md, CLAUDE.md, GEMINI.md       # Chỉ dẫn; không ghi đè file đã có
  .ao/
    SESSION.md                         # Record dễ đọc cho người/agent
    ui-preferences.json                # Settings form và saved setups
    attachments/                       # File đính kèm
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
        last-message.md                # Khi CLI dùng outfile
        commands.json                  # Khi có command gate
      teams/<team-id>.json
      teams/<team-id>/                 # Artifact, step chat, diff
      session/                         # Summary/state theo task

<AO_HOME>/                             # Mặc định ~/.agent-orchestrator
  config.json, agents.json, profile.json
  ssh-hosts/<profile-id>.json
  vault/<profile-id>.json
  telegram/                            # Config không chứa bot token
  directory-writers/                   # Registry truy cập/khóa local
  skills/, workspaces/, tmp/, sync/
```

Artifact chỉ xuất hiện khi dùng tính năng tương ứng. Worktree nằm dưới `.ao/worktrees/<run-id>` của working directory thực tế, có thể khác project gateway. Dữ liệu legacy có thể ở `.ao/runs`; khi phát triển dùng `runsDir(cwd)`, không hard-code đường dẫn này.

Nếu đặt `sessionsDir`, dữ liệu run/team/session và các file cạnh runs ở `<shared>/users/<profile-id>/<project-basename>/...`. Dùng tên folder project phân biệt và profile ID nhất quán giữa các máy. Đổi profile ID không tự chuyển dữ liệu cũ. File metadata/history là văn bản, không được mã hóa như vault. Native CLI sessions và provider login vẫn ở kho riêng của CLI.

### State, timeout và phục hồi

- Run thường có trạng thái `running`, `done`, `failed`, `timeout`, `cancelled`, `paused`, `lost`. Team có thêm planning/awaiting/running/synthesizing/partial và trạng thái từng step.
- Settings, queue và kết quả nằm trên đĩa; scheduler/Promise/PTY đang sống nằm trong tiến trình. Restart không tự tiếp quản mọi process hay thao tác remote.
- Một gateway giữ lease cho project. Lease ghi PID/host và theo dõi CLI child; không xóa lock khi owner hoặc child còn chạy.
- Task độc lập có cảnh báo thư mục chồng lấn; **Lock working folder** mới giữ độc quyền. Team còn có lịch phụ thuộc và kiểm tra xung đột riêng. Đây không phải distributed lock giữa các máy đồng bộ file.
- Timeout thường 20 phút, Full access mặc định 60 phút; bước remote có chính sách tối thiểu riêng. Thời gian chờ duyệt và timeout của một yêu cầu duyệt được xử lý riêng.
- Stop/cancel không rollback file, Git hay trạng thái server; worktree không tự merge. Recover cần đối chiếu log/diff và process còn sống.
- Terminal giữ replay trong bộ nhớ, tối đa 512 KiB/session, hết hạn sau 10 phút không có browser. Tắt server đóng terminal; reload trình duyệt khác với restart server.

### Ranh giới bảo mật

Server bind loopback, kiểm tra Host/Origin. Profile local chỉ là định danh dữ liệu, không phải cổng đăng nhập cloud hoặc xác thực cho dịch vụ Internet. Terminal nhập tay dùng quyền OS, độc lập với task Access.

Gateway chỉ cho phép trường đầu vào hợp lệ; JSON không thể cấp `INTERNAL_APPROVAL`. Bí mật bot/Vault được lọc khỏi worker environment và không nằm trong config/public response. Vault SSH mã hóa AES-256-GCM với khóa scrypt; metadata task không mặc nhiên được mã hóa.

Codex chạy thường dùng sandbox `read-only`/`workspace-write`. Riêng đường `askCmd` qua app-server hiện yêu cầu `approvalPolicy: untrusted`, `sandbox: danger-full-access`, định tuyến quyết định qua gate và tắt MCP/plugins/apps/computer/browser tools để hạn chế đường ngoài gate. Command approval không phải OS sandbox độc lập do Orchestrator xây dựng. Xem [src/codex-driver.js](src/codex-driver.js) khi thay đổi cơ chế này.

## Hướng dẫn phát triển và kiểm thử

### Thêm hoặc sửa tính năng

1. Đọc `AGENTS.md`, `.ao/SESSION.md` và code của luồng liên quan.
2. Thêm/validate trường task ở gateway; không truyền nguyên HTTP/Telegram body vào runner. Setting bền vững cần cập nhật cả form, preferences, conversation settings và queued follow-up.
3. Để transport chuyển đổi input/output; thực thi nằm trong runner/team/adapter. Resume dùng ID cụ thể, kiểm tra agent/máy/thư mục và áp quyền hiện tại.
4. Kiểm tra native CLI format/protocol bằng fixture. Custom command không mặc nhiên có session resume, command approval hoặc sandbox của preset.
5. Test hành vi bằng CLI/Telegram giả, `AO_HOME` và project tạm, không gọi tài khoản thật. Với UI, kiểm tra desktop/mobile, polling, scrolling, focus và escaping.
6. Ghi README theo hành vi cuối, gồm dữ liệu lưu ở đâu, ảnh hưởng restart/cancel và giới hạn thực tế.

### Chạy test

```sh
npm test
node --test tests/conversation-context.test.js tests/windows-encoding.test.js
node --test tests/task-navigation-ui.test.js
```

`npm test` chạy `node --test`, có thể discover cả test trong collection skill đã tải. Khi chẩn đoán, tách bộ test ứng dụng khỏi skill ngoài bằng danh sách file rõ ràng:

```sh
# bash/zsh
node --test tests/*.test.js
```

```powershell
# PowerShell: không phụ thuộc shell glob
$projectTests = @(Get-ChildItem -LiteralPath .\tests -Filter '*.test.js' | ForEach-Object { $_.FullName })
node --test @projectTests
```

Test bao phủ runner/team, quyền/gate, settings/queue/retry/pause/recover, native context, Telegram giả, vault, SSH/files/PTY, UTF-8 và UI headless. UI test dùng Chrome/Edge/Chromium được phát hiện hoặc `AO_TEST_BROWSER`; test phụ thuộc công cụ hệ thống có thể skip khi thiếu công cụ. Không diễn giải một test bị skip là tính năng đã được xác minh trên máy đó.

### Skills và đóng gói

`skills/core/` là skill trong Git; collection khác được tải theo [skills/sources.json](skills/sources.json). Skill riêng ở `AO_HOME/skills/<name>/SKILL.md`. Nhắc `@skill-id` trong lượt muốn dùng; tối đa 6 skill, 24.000 ký tự/skill và 60.000 ký tự tổng trong handoff. Importer ghi nguồn/license vào `SOURCE.md` và phần bỏ qua vào `SKIPPED.md`. Xem [skills/README.md](skills/README.md).

```sh
npm run skills:update
npm run skills:update -- <source-id>
npm pack
```

`npm pack` dùng trường `files` của manifest, không bundle frontend. Kiểm tra nội dung gói trước khi phân phối: không mặc định coi toàn bộ repo, test hay collection skill nhập sẽ nằm trong package. License ứng dụng là MIT theo manifest; CLI/provider/skill có điều khoản riêng.

Backend thay đổi cần restart app khi các task/terminal đã được kiểm tra. Asset UI có thể nạp lại bằng reload trang. Đừng dừng tiến trình làm việc chỉ để refresh giao diện.

### API nội bộ để đọc source

Các route dưới `/api`, dùng JSON; chưa có cam kết versioning như public service.

| Route | Chức năng |
|---|---|
| `GET /health`, `GET /state` | Health và snapshot UI |
| `POST /runs`, `POST /teams` | Tạo task/team |
| `GET /runs/:id`, `GET /teams/:id` | Metadata/output và dữ liệu chi tiết |
| `POST /runs/:id/reply`, `POST /teams/:id/reply` | Hỏi tiếp |
| `GET/POST /runs/:id/settings`, `GET/POST /teams/:id/settings` | Settings lượt sau |
| `POST /runs/:id/queue`, `POST /teams/:id/queue` | Tin chờ |
| `POST /teams/:id/steps/:step/stop` | Dừng worker của step |
| `POST /teams/:id/retry` | Retry step (`stepId`) hoặc turn (`turn: true`) |
| `GET /runs/:id/commands`, `GET /teams/:id/commands` | Lệnh/output đã ghi |
| `/approvals`, `/task-trash`, `/preferences` | Duyệt, khôi phục lịch sử và saved setups |
| `/ssh`, `/terminal`, `/vault`, `/secrets`, `/telegram` | Workspace và các tích hợp |

WebSocket terminal dùng `/api/ssh/sessions/:id/socket` hoặc `/api/terminal/sessions/:id/socket`, kiểm tra owner/origin và thông điệp đầu vào. Không đổi bind address để công khai API rồi coi đó là dịch vụ đã có xác thực remote.

Các phần tiếp theo là hướng dẫn vận hành giao diện và tính năng cụ thể.

## Studio workspace

Use **Open tabs** or **History** below **Tasks** and **SSH**. Both lists use the same scroll area. Open tabs are available in both workspaces and remembered in the browser session. Closing a tab hides its view while work continues. Returning to **New task** keeps the unsent goal. **+ New** starts a fresh task.

Use **Theme** at the top right to choose **Night Owl**, **Sandstone**, **Midnight**, **Aubergine**, or the classic **Light/Dark** appearance. Night Owl replaces Porcelain and uses the saved Porcelain selection. Changes apply immediately and are remembered in this browser. The project path appears in the bottom status bar.

Use the title bar button, sidebar chevron or **Ctrl+B** to collapse the sidebar to navigation icons. On narrow screens the title bar button opens a drawer that closes when you choose a task. Use **Up/Down** to move between tabs and **Enter** to open the focused one. Drag the sidebar divider or focus it and use the arrow keys to resize it. Double-click restores the default width. The width is remembered locally.

**Conversation** shows replies and the latest result. **Progress** shows agent updates and any reasoning summaries the CLI supplies. Workflow, Conversation and Progress fit the available screen height on first load. Long content scrolls inside its own tab; the task header, turn cards and tab bar stay visible, with the reply box outside the scrolling conversation. Scroll positions survive tab switches and live updates. A running team opens in **Workflow**, with the step list or graph on the left and live commands on the right. Graph **Fit** uses both the available width and height; long step lists and zoomed graphs scroll within the workflow viewport. The live commands panel fills the left column's height and scrolls its command list internally; its header, filter and history shortcut stay visible. Full command history opens below both columns inside the Workflow tab. On narrow screens the panels stack within the available height. Standalone tasks have a **Commands** tab. When a step needs approval, it pulses together with the live commands panel. Use **View details** on a notification to open the requesting task and command.

On Windows, agent handoffs specify UTF-8 console/pipeline setup and explicit `Get-Content -Encoding utf8` for project files. Local PowerShell terminals initialize these defaults inside their own process, and Python subprocesses default to UTF-8 unless configured otherwise. User profiles and system code pages are unchanged. **Live commands** and **Command history** recover reversible UTF-8 text that was misread as Windows-1252/Latin-1, including Vietnamese. A **UTF-8 display recovery** label offers **Original output** for comparison; stored output, raw logs and command text remain untouched. Recovery cannot restore characters already replaced by `?` or `�`.

## Navigation

**Setup** opens a window over the current workspace with **Agents**, **Skills**, **Sessions**, **Telegram** and **Credentials**. Close it to return to the task or terminal you were using.

## This computer (local terminal)

**SSH** lists **This computer** as the first card, above your SSH hosts: click it for the default shell, or a shell chip (PowerShell, Ubuntu (WSL), Git Bash, Command Prompt). Local panes and SSH panes mix freely: split columns/rows and 4/6/8-pane grids, **Broadcast**, **Fullscreen**, **Files** and the **✦ Ask** agent all work the same way. Older `#terminal` links open SSH with a local shell.

A pane header has: name (click to switch shell or host), **Files**, **+** (open beside), **✦ Ask** (agent panel, closed by default), **Copy**, **Paste**, **A− / A+**, **⫽** split, **↻** restart/reconnect and **×**.

Drag SSH host cards to change their order (or focus a card and press **Alt+↑ / Alt+↓**). The order is saved for your profile on the server.

- Shells are detected on the server: **PowerShell**, every installed **WSL** distribution (for example *Ubuntu (WSL)*), **Git Bash** and **Command Prompt** on Windows; the login shell, bash and zsh elsewhere. Pick one under **This computer** in the host list, from **+ New** in the toolbar (which also lists saved SSH hosts and *Add SSH host…*), or from a pane's host menu / **+**. The browser only sends a shell id from that list, never a program path, arguments or environment.
- A WSL pane is a real Linux shell (its own `apt`, `vim`, `/home`); it starts in the project folder through `/mnt/<drive>/…`. PowerShell does not translate Linux commands: `ls`, `cat`, `rm` are PowerShell aliases with different options, and Git for Windows' `vim`, `grep`, `sed` are added to that pane's PATH only.
- New panes start in the project folder passed to `ao ui`. Commands use your OS account permissions, independently of task access settings.
- **Files** on a local pane browses this computer's disk, downloads files (folders as `.tar.gz` using the system `tar`), uploads without overwriting unless you confirm, and pushes a file to an HTTP URL.
- **✦ Ask** on a local pane runs your Claude/Codex/Gemini CLI on this computer in the project folder, with the same modes as SSH panes (Auto, Ask before changes, Plan then approve, Discuss only).
- Local and SSH sessions share the 12-session limit. Sessions without a browser connection expire after 10 minutes; closing Orchestrator ends them. `AO_LOCAL_SHELL=off` disables local shells, or set it to a shell executable to add it as the default.

## SSH Workspace

The Web UI is in English. Run `npm install` after updating, then `npm start`. Open **SSH** and click **Connect** to start an interactive terminal inside the application.

- Up to 12 simultaneous SSH sessions and up to 8 panes on screen (single, split, 4-, 6- and 8-pane grids; the layout grows as you open sessions), tabs, draggable dividers and font controls.
- **Broadcast**: open the recipient bar, select at least two connected sessions, then click **Start broadcast**. Typing, Enter, control keys and paste in a selected terminal go to the selected group, including selected tabs outside the current layout. Unselected terminals stay independent. Amber headers and SYNC tabs identify recipients. Changing recipients, closing/disconnecting a selected session, or reloading the page stops broadcast; new sessions are not added automatically.
- Keys work like a desktop console: **Ctrl+C** copies a selection or sends ^C, **Ctrl+V** / **Shift+Insert** paste (Ctrl+Shift+C/V also work). While a terminal has focus, every other Ctrl combination goes to the terminal, not the page (Ctrl+digits, Ctrl+Shift+letters…); **Ctrl+= / Ctrl+- / Ctrl+0** change the terminal font size and Ctrl+/ sends `^_`. Only DevTools (Ctrl+Shift+I/J) and AltGr characters stay with the browser. Browsers reserve Ctrl+W/T/N/Tab for themselves. In **Fullscreen** (Edge/Chrome keyboard lock; hold Esc to leave) they become workspace shortcuts: **Ctrl+T** opens a new session to the focused host, **Ctrl+Tab / Ctrl+Shift+Tab** focus the next / previous session, **Ctrl+W** closes the focused session and focuses the one beside it. Outside fullscreen the browser asks before closing a page with live sessions.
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
- Connection metadata is stored per local profile in `AO_HOME/ssh-hosts/<profile>.json` (default `~/.agent-orchestrator/ssh-hosts/`). The existing discovered host list is copied once on first use. Later changes to SSH files do not change your inventory. **Import** explicitly adds selected suggestions.
- **Delete** removes the application connection and its saved credentials, without editing SSH config, known_hosts, private keys or the remote server. If the vault is locked, encrypted credentials are removed after unlocking. Active terminals stay open until closed.
- Reloading the page reattaches to sessions while the app server is running. Detached sessions are closed after 10 minutes; stopping the server closes them immediately. Terminal history is kept in memory only (512 KiB per session).

OpenSSH must be installed and available as `ssh` on `PATH`. Agent CLI sign-in still uses its own native terminal window.

## Conversation settings

Standalone tasks show earlier turns as collapsed question previews above the current turn. Click a preview (or focus it and press Enter/Space) to reopen its full question and answer. Open turns stay open during live updates; opening a task or starting a follow-up collapses earlier turns again. This only changes the display; saved history is retained.

Turn của team là các thẻ trải ngang, cuộn khi vượt chiều rộng; thẻ đang chọn được làm sáng. Mỗi thẻ có **Retry turn N**, chỉ lập kế hoạch và chạy lại câu hỏi của chính turn đó, với settings đã lưu và quyền agent hiện tại. Attempt mới được thêm cuối lịch sử; các turn sau giữ nguyên kết quả, không tự chạy lại dù kế thừa turn được retry. Cần kết thúc/dừng lượt hoạt động trước khi retry.

Mỗi turn lưu `contextSources`, là các attempt kết quả được dùng làm ngữ cảnh. Khi nguồn có attempt mới hoàn thành (`done`/`partial`), các turn dùng bản cũ được đánh dấu **Out of date** trên thẻ và Workflow/Graph, có liên kết tới kết quả mới và khuyến nghị **Retry turn N**. Cảnh báo lan qua nguồn context bị cũ, không đổi trạng thái hoàn thành, không sửa kết quả và không tự phát sinh run. Retry đang chạy hoặc thất bại không thay thế kết quả nguồn còn dùng được. Với lịch sử cũ chưa có snapshot, quan hệ được suy ra từ lịch sử tại thời điểm tạo turn.

Khi người dùng chủ động retry một turn bị cũ, handoff lấy phiên bản mới nhất của đúng các nguồn context mà turn đó đã kế thừa. Các turn khác vẫn cần được người dùng chọn retry riêng. Follow-up mới dùng các kết quả hiện hành trong phạm vi context mode/N đã chọn; chỉ resume native nếu phiên trước còn bao phủ đúng các nguồn đó, nếu không sẽ dựng lại context để tránh giữ dữ liệu cũ hoặc thiếu nguồn. `continues` chỉ sắp xếp lịch sử attempt, không phải cạnh tự động chạy lại downstream.

In Workflow's List or Graph, **Stop** on a running worker step cancels only that worker. Independent steps continue; steps depending on its result are blocked. Once the turn finishes, **Retry** on a step reruns that step and its affected dependencies using the existing plan.

**Conversation context** defaults to **Keep conversation — resume CLI session**. Claude, Codex (including command approval through app-server) and Gemini follow-ups resume their explicit saved session ID, retaining the CLI's conversation and tool history. Current access, rules, model, folders, servers and command approvals are applied for each turn. Team planning and synthesis continue the Lead's session; new worker steps get independent sessions. The CLI can still compact context automatically according to its own settings. Collapsing questions in the UI works independently in either context mode.

Choose **Save tokens — send recent questions and results** to start a fresh CLI session for each follow-up with a limited handoff. **Maximum earlier turns** defaults to **12** and can be edited from **1 to 100**. Each included question and result is limited to 4,000 characters; automatic memory for this task is omitted. Explicit context, attachments and any earlier tasks you selected remain available. This reduces the history sent to the CLI; actual token savings depend on the workload and provider caching. The complete saved UI history remains available.

Context mode and the turn limit are retained in saved setups and **Settings for next turn**, including queued follow-ups. Switching from recent mode back to Keep conversation restores the full saved question/result history into a fresh native session, then resumes it on later turns. Old tasks without a saved CLI session, custom CLIs, changes of agent/machine/working folder, and side questions to a still-running worker also use full saved question/result replay. Run details say when this fallback is used; it cannot reconstruct tool events that were never saved by Orchestrator. A known native session that the CLI cannot load reports an error rather than silently retrying work in another session. Native session files stay in the CLI's local storage and are not included in task exports.

**Saved setups (optional)** lưu cấu hình dùng lại trong `.ao/ui-preferences.json`: single/team, agent/model/reasoning, task access, rules, song song, cách phối hợp, context mode và giới hạn lịch sử. Không lưu Goal, nội dung context, file, reference folders hoặc SSH targets. **Save current setup…** cho xem trước; cùng tên sẽ cập nhật mẫu cũ. **Delete saved setup** xóa mẫu mà giữ form/lịch sử task. Cấu hình vừa dùng được nhớ riêng với các mẫu đặt tên.

**How the team should work** is a separate planning preference shown in Team mode. **Let the lead decide** is the default and requires no selection. **Work, then review** asks for implementation followed by a review step; **Analyze independently, then compare** asks for independent investigation followed by comparison. These choices do not start a task or replace the agents, access or server targets you selected.

**Delete task** in the list or conversation moves the whole conversation and its turns to **Deleted tasks**, including worker history for a team. Stop a running task first. Its project files, branches and remote changes remain intact. **Deleted tasks → Restore** puts the history back; canceled queued follow-ups do not restart. Deletion records are stored in `task-trash.json` alongside the selected task storage (local or shared); run history remains available for restoration.

In a task conversation, **Settings for next turn** reopens the task form. Update access, rules, reference folders, agent/model or team roster, workflow/parallelism, context, files and selected SSH servers, then **Save and return**. The optional Goal becomes your next message draft. History is retained; follow-ups, including queued messages, load the latest saved conversation settings when they start. A running turn or approved plan keeps its own settings. Conversation settings survive restarting the app.

**Working folder** chooses where a local single agent or team actually runs. Add a project using **Browse this computer…**, then select that reference folder as the working folder. Runs and conversations are stored with the app project. Select the specific project folders you need and keep unrelated reference folders read-only. Write tasks require edit access to their chosen folder. A local working folder cannot be combined with selected SSH servers.

By default, separate tasks can run at the same time, including in the same folder. If their working folders or writable references overlap, the task that starts editing later shows **Overlapping writable folders** with the shared path and the other task's name when available. Within one team's shared checkout, local steps follow their dependencies and serialize writes.

Select **Lock working folder** beside the folder picker to reserve that local folder for a task while it runs. Orchestrator blocks other tasks whose working or reference folders overlap the locked path, including read-only tasks, and identifies the task holding the lock. If a task is already using the folder, you can retry the lock when that task finishes. The lock releases when the task ends, pauses, or waits for plan approval. Resuming or approving checks the folder again. The lock coordinates Orchestrator tasks on this computer.

General task agents receive current SSH Workspace connection metadata, so “available SSH” refers to that saved list. **Run on servers** and **Reference folders** appear first in the task configuration, including **Settings for next turn**. Tick multiple servers directly, filter by name/address/user, or use **Select shown**; **Clear selection** removes all selected targets. Choose a login for each selected server. Inventory alone provides context; prepared SSH configurations cover only selected servers, and each team worker receives only its assigned subset. These general tasks do not inherit a terminal's password, sudo state or working directory. The per-session Agent sidebar uses its own session's target, shared login and remote working-folder selection as described above.

## Cài đặt

Tool chạy trên máy của từng người dùng; không có máy chủ và không có đăng nhập. Cần Node.js 18 trở lên. Không cần công cụ build C++: terminal dùng `@lydell/node-pty`, có sẵn bản build cho Windows, macOS và Linux (x64, arm64).

```sh
npm install -g ao-orchestrator
cd /du-an/cua-ban
ao ui
```

Lần chạy đầu, `ao ui` tải các skill công khai trong nền vào `~/.agent-orchestrator/skills-library` (cần `git`); app mở ngay, trang Skills đầy dần khi tải xong. Đặt `AO_SKIP_SKILLS=1` để bỏ qua, `AO_SKILLS_DIR` để đổi chỗ lưu. Mọi dữ liệu (task, cấu hình, mật khẩu đã lưu, artifact) nằm trên máy người dùng: `~/.agent-orchestrator` và `.ao/`, `artifacts/` trong thư mục dự án.

Cách khác:

```sh
# từ source (clone về): skill tải vào ./skills
npm install && npm start

# từ một file: chạy `npm pack` trong thư mục này, gửi file .tgz cho người dùng
npm install -g ./ao-orchestrator-0.1.0.tgz
```

## Dùng trong 3 bước

1. **Mở bảng điều khiển** trong thư mục dự án: `ao`
2. **Thêm agent**: ở cột trái bấm **Cài đặt** rồi **Đăng nhập** — một terminal mở ra, trình duyệt hiện trang đăng nhập (Google cho Gemini, ChatGPT cho Codex, Claude cho Claude Code). Xong bấm ↻.
3. **Giao việc**: mở **Tasks**, nhập mục tiêu, chọn một agent hoặc một nhóm (Lead + workers).

Gõ lại `npm start` hoặc `ao ui` để mở giao diện hiện có nếu Orchestrator đang chạy cho cùng dự án. Thêm `--no-open` để chỉ hiện địa chỉ (`npm start -- --no-open`).

## Lệnh

| Lệnh | Việc |
|---|---|
| `ao` / `ao ui` | Web UI local (127.0.0.1:4317) |
| `ao run codex "review src/" -f src/a.js [--model tên] [--access write] [--rule ask,opsNoApply] [--isolate]` | Giao việc từ terminal |
| `ao approve <run_id>` | Duyệt kế hoạch của run "Duyệt trước khi làm" |
| `ao session` / `ao session refresh` / `ao session push` / `ao session pull` | Bản ghi phiên: in ra, cho AI cập nhật, đẩy lên / kéo về qua git |
| `ao export` / `ao import <file>` / `ao sessions [thư mục]` | Mang gói phiên sang máy khác bằng file hoặc thư mục dùng chung |
| `ao profile [tên] [--id id]` | Xem / đổi hồ sơ cục bộ |
| `ao agents` | Trạng thái các agent |
| `ao init` | Tạo `AGENTS.md` + `CLAUDE.md` + `GEMINI.md` (context dùng chung) |

## Các trang trong UI

- **Công việc**: giao mục tiêu cho một agent hoặc nhóm; theo dõi sơ đồ Lead → worker → tổng hợp, hoạt động công cụ và kết quả. Ô chat luôn ở cuối khung để hỏi tiếp sau khi xong; các lượt cùng cuộc trao đổi được gộp thành một mục trong danh sách.
- **Phiên**: bản ghi phiên do AI tổng hợp (nhiệm vụ, việc con, lỗi, lỗ hổng, việc dang dở), nút cập nhật, đẩy lên, kéo về, xuất, nhập.
- **Agent**: trạng thái, tài khoản đang liên kết (email, gói) và mức sử dụng.
  - *Qua Orchestrator*: số lượt, thời gian, token của các lần giao việc bằng tool này trong dự án đang mở.
  - *Claude · trên máy này*: token 5 giờ / hôm nay / 7 ngày, tính từ log phiên `~/.claude/projects` (gồm cả lúc dùng Claude Code trực tiếp).
  - *Codex*: % hạn mức cửa sổ 5 giờ và tuần, token hôm nay / 7 ngày — hỏi trực tiếp Codex CLI (`codex app-server`), khớp với trang usage của ChatGPT.
  - *Claude*: CLI chỉ báo trạng thái hạn mức và giờ đặt lại (ghi lại sau mỗi lần giao việc cho Claude), không báo %. Con số % chỉ xem được bằng `/usage` trong Claude Code hoặc trên claude.ai.
  - Gemini không cho bên ngoài đọc hạn mức.
  - Nút **Làm mới** ở góc khung *Mức sử dụng* hỏi lại CLI và quét lại token ngay (bỏ qua bộ nhớ đệm 30 giây / 2 phút); nút **Kiểm tra lại** ở đầu trang làm việc đó cho mọi agent.
- **Máy SSH**: các máy đã cấu hình hoặc từng kết nối, gộp từ `~/.ssh/config`, `~/.ssh/known_hosts` và lịch sử lệnh `ssh` của PowerShell/bash/zsh (để biết user). Có lọc, copy lệnh, mở SSH trong terminal mới.

Dữ liệu được hiển thị cục bộ ở 127.0.0.1. Nếu bật Telegram, mục tiêu, kế hoạch, tiến độ và kết quả của cuộc trao đổi Telegram được gửi qua Telegram Bot API; đồng bộ phiên qua git vẫn là tuỳ chọn riêng.

## Chọn model, và chế độ Nhóm

**Model.** Mỗi lần chạy dùng: model chọn ở task → nếu không có thì *model mặc định* của agent (đặt trên thẻ agent ở trang Agent) → nếu không có thì để CLI tự chọn. Ô model có gợi ý, nhưng gõ tay model nào cũng được:

- **Codex** có lệnh liệt kê model (`codex app-server` → `model/list`), nên danh sách lấy thẳng từ tài khoản của bạn.
- **Claude Code**: đọc trực tiếp metadata `initialize` của CLI, cùng nguồn với `supportedModels()` trong Agent SDK. Hiện cả bí danh (như `fable`) lẫn ID cụ thể mà CLI trả về (như `claude-fable-5-2`), kèm phiên bản CLI và nguồn danh sách. Nút **Lấy lại model** bỏ qua bộ nhớ đệm. Truy vấn này không gửi prompt suy luận; log/settings cũ chỉ được dùng dự phòng nếu CLI không trả metadata, và UI ghi rõ khi dùng dự phòng. Danh sách CLI chưa phải phép thử quyền sử dụng thực tế của từng model.
- **Gemini** gõ tay.

**Gợi ý chỉ là danh sách tên — bấm "Thử" mới biết model có dùng được thật không.** Nút *Thử* chạy đúng lệnh mà tool sẽ dùng khi giao việc, với một câu hỏi tí hon, ở thư mục tạm (không đụng vào dự án), rồi báo: dùng được hay không, mất bao lâu, và **model nào thật sự đã trả lời**. Nút *Thử tất cả* chạy lần lượt mọi model trong gợi ý — mỗi model một lượt gọi, tính vào hạn mức, nên có hỏi lại trước khi chạy. Kết quả lưu ở `~/.agent-orchestrator/model-tests.json` và hiện ngay trong ô gợi ý.

Hai điều hay gặp mà phép thử này chỉ ra:

- **Bí danh trỏ tới model cũ hơn bạn tưởng.** Ví dụ trên một máy: `opus` → `claude-opus-4-8`, trong khi gõ thẳng `claude-opus-5` thì chạy đúng Opus 5. Muốn chắc chắn thì dùng tên model đầy đủ.
- **CLI cũ không chạy được model mới**: lỗi `Claude Code 2.1.158 does not support this model; version 2.1.280 or newer is required`. Bấm **Cập nhật CLI** trên thẻ agent rồi thử lại.

Với Claude, "model nào đã trả lời" lấy từ chính message trả lời trong `stream-json`. Không dùng `modelUsage` vì Claude Code còn gọi thêm một model phụ (haiku) cho việc nền, nên trong đó luôn có từ hai model. Trong lệnh của agent, `{model}` là chỗ chèn `<cờ> <model>`.

**Nhóm — Lead tự chia việc.** Ở form Giao việc chọn **Nhóm**, rồi chọn:

- **Lead**: agent + model bất kỳ (ví dụ Codex với model mạnh). Lead lập kế hoạch và tổng hợp.
- **Worker**: tối đa 6 dòng agent + model (cùng một agent với model khác nhau cũng được, ví dụ Codex model nhẹ).
- **Chạy song song**: số việc con chạy cùng lúc.

Diễn biến: Lead đọc dự án và trả về kế hoạch (tối đa 8 việc con, mỗi việc ghi rõ giao cho worker nào, mức quyền, phụ thuộc việc nào) → tool chạy các việc con song song theo đúng thứ tự phụ thuộc, việc sau nhận kết quả của việc nó phụ thuộc → Lead nhận mọi kết quả và viết câu trả lời cuối. Mỗi bước là một lần chạy bình thường, bấm vào để xem gói bàn giao, kết quả và log.

Sơ đồ chỉ rõ các việc có thể chạy song song và các bước nhận kết quả của nhau. Bảng hoạt động hiện tối đa 16 sự kiện bàn giao/công cụ; log gốc thu gọn ở khung riêng (30 hoặc 200 dòng) và tải đầy đủ qua server. Công cụ hiện được từ Claude stream-json và Codex text/JSON; CLI khác vẫn có log gốc khi không có sự kiện nhận diện được. Đây là bàn giao qua orchestrator, worker không tự gọi hay tự giao việc cho nhau.

Sau khi xong, nhập yêu cầu trong ô **Trao đổi tiếp** rồi gửi (hoặc Ctrl+Enter). Nhóm bắt đầu một lượt lập kế hoạch → thực hiện → tổng hợp mới, giữ đội hình, model, trần quyền và ngữ cảnh các lượt trước. Task đơn tiếp tục với cùng agent và worktree nếu có. Trong lúc chạy, có thể soạn nháp hoặc gửi bổ sung vào hàng đợi. Bản nháp được giữ khi chuyển mục hoặc tải lại trang trong cùng phiên trình duyệt. Nếu một số việc thất bại, nhóm hiện **Xong một phần**, vẫn giữ kết quả đã có để tiếp tục.

Các thao tác thường dùng:

- **Thử lại:** ở bước lỗi/bị chặn, chạy lại phần đó cùng các phụ thuộc chưa xong và các bước cần nhận kết quả mới. Giữ nguyên run và kết quả của bước thành công; không gọi Lead lập lại toàn bộ kế hoạch. Lượt thử lại nằm trong cùng cuộc trao đổi.
- **Gửi bổ sung:** có thể gửi trong lúc đang chạy hoặc chờ duyệt. Tin được lưu trên đĩa, hiện rõ đang chờ/đã áp dụng/chưa áp dụng; chỉ bắt đầu sau lượt hiện tại. Tối đa 5 tin chờ trong một cuộc trao đổi. Nếu lượt trước lỗi, bị huỷ hoặc mất dấu, tin chưa được tự áp dụng để người dùng kiểm tra. Có nút bỏ tin chờ.
- **Cách nhóm phối hợp:** mặc định để Lead tự chia việc; có thể chọn làm rồi review, hoặc phân tích độc lập rồi so sánh. **Saved setups** là mục riêng để lưu và xóa cấu hình agent/model/quyền theo tên trong `.ao/ui-preferences.json`; có thể bỏ qua khi bắt đầu. Chọn mẫu chỉ điền cấu hình, chưa chạy task.
- **Kết quả và diff:** báo cáo hiển thị Markdown, bảng và code. Mục File đã thay đổi so sánh working tree với lúc bắt đầu, không trộn thay đổi đã có sẵn từ trước. Có giới hạn dung lượng; tác vụ chạy đồng thời ngoài nhóm có thể góp thay đổi. Cần Git để chụp diff; file binary/lớn chỉ có thông tin khi nằm trong giới hạn quét.
- **Graph:** bật Graph để xem node và cạnh phụ thuộc; cạnh chuyển động chỉ ra bước đang nhận việc. Bấm node mở run thật. Danh sách là lựa chọn gọn hơn trên di động. Bảng hoạt động ưu tiên mỗi agent một hoạt động gần nhất, lịch sử bàn giao thu gọn bên dưới.

Ví dụ chạy thật nằm tại `examples/agent-collaboration/`: Codex viết `task-summary.mjs`, Claude viết 8 test song song, Codex nhận hai báo cáo rồi review và chạy test. Chạy lại ví dụ bằng `node --test examples/agent-collaboration/task-summary.test.mjs`. Đây là ví dụ độc lập, không dùng tài khoản AI khi chỉ chạy kiểm thử đã có.

Chạy `npm test` để kiểm tra API, quyền, lịch sử hội thoại, bàn giao, tải log và giao thức liệt kê model bằng CLI giả trong thư mục tạm, không sử dụng tài khoản AI thật.

- Mức quyền chọn ở form là **trần** cho mọi việc con; quy tắc của từng agent vẫn được áp.
- Bật "Duyệt trước khi làm" (ở task, hoặc ở agent của Lead hay của bất kỳ worker nào) thì tool dừng sau khi Lead lập kế hoạch, chờ bạn bấm **Duyệt và chạy**.
- Trong cùng team, scheduler tuần tự hóa bước local có quyền ghi với bước local xung đột. Giữa các task độc lập, mặc định chỉ cảnh báo thư mục chồng lấn; dùng **Lock working folder** khi cần giữ độc quyền. Không có khóa từng file hoặc khóa phân tán giữa các máy.
- Việc điều phối chạy trong tiến trình của UI: tắt tool giữa chừng thì nhóm dừng (đánh dấu "Mất dấu"), các bước đã xong vẫn xem được.

## Quyền và quy tắc

Hai trục khác nhau, đừng lẫn:

- **Quyền** — mức truy cập mà adapter yêu cầu qua cờ của CLI và phạm vi trong handoff. Khả năng chặn thực tế phụ thuộc CLI/sandbox/adapter; không phải sandbox OS riêng của Orchestrator. Mỗi task đúng một mức.
- **Quy tắc** — ràng buộc thêm *bên trong* mức quyền đó. Quy tắc có dấu ● được dịch thành cờ cấm lệnh của CLI (chặn thật); quy tắc còn lại ghi vào gói bàn giao như chỉ dẫn bắt buộc.

Ví dụ: quyền "Toàn quyền" cho agent chạy lệnh shell; quy tắc "Không restart dịch vụ" cấm riêng nhóm lệnh `systemctl`, `docker stop`… trong khi vẫn chạy được các lệnh khác.

| Quyền | Ý nghĩa |
|---|---|
| `read` Chỉ đọc | Đọc và phân tích. Không sửa file, không chạy lệnh thay đổi gì (mặc định) |
| `write` Đọc + sửa file | Tạo và sửa file dự án; không dùng shell command làm thay đổi hệ thống |
| `full` Toàn quyền | Sửa file và chạy lệnh shell dưới quyền tài khoản của bạn |

Đặt ở hai nơi: **ở agent** (trang Agent — áp cho mọi task giao cho agent đó; chọn *Theo task* nghĩa là không khoá) và **ở task** (form Giao việc, hoặc tham số `access` / `rules` của tool `delegate`). Thiết lập ở agent thắng: mức quyền agent đã đặt ghi đè mức của task, quy tắc agent đã bật thì task không tắt được.

**Codex trên Windows:** khi chạy bằng sandbox `workspace-write`, mục **This computer** chỉ mở phạm vi đọc. Quyền ghi áp dụng cho thư mục dự án và các thư mục con cụ thể được chọn **Writable**, ví dụ `D:/freelance`. Tool không truyền gốc ổ đĩa (`C:/`, `D:/`...) làm writable root vì Windows có thể từ chối cấp ACL ở gốc ổ, khiến mọi lệnh bị lỗi `setup refresh had errors` trước khi chạy. Phạm vi thực tế được ghi trong Notes và gói bàn giao; không tự nâng quyền hoặc tắt sandbox.

**Cài đặt trên máy sau khi duyệt:** dùng **This computer — Writable + Full access + Approve system-changing commands**. Phạm vi toàn máy được giữ trong chế độ này; Codex đi qua approval driver để hỏi từng lệnh thay đổi hệ thống, thay vì cấp writable root cho cả ổ C. Ở mức Read/Write, `askCmd` chỉ là lựa chọn được lưu cho chế độ Full, chưa bật kênh duyệt lệnh; giao diện hiện **Needs Full**.

Thiết lập quyền và runtime đã lưu cho hội thoại cũng áp dụng khi **Retry** lượt hoặc bước cũ; câu hỏi gốc và các kết quả được giữ lại không đổi. Nếu chưa lưu thiết lập mới, Retry giữ cấu hình của lượt cũ. Với task Full + duyệt lệnh, bước thay đổi dữ liệu được chạy qua kênh duyệt dù Lead ghi mức Write; bước rà soát Read vẫn chỉ đọc. Worker khai báo kết quả `partial` hoặc `blocked` sẽ không được đánh dấu Done chỉ vì CLI kết thúc với exit code 0.

**Áp dụng Settings vào lượt đang chạy:** mở **Task settings** và chọn **Save & apply now**. App kiểm tra cấu hình trước, yêu cầu dừng agent, đợi tiến trình cũ kết thúc rồi tiếp tục cùng lượt với model, reasoning, quyền và folder tham chiếu mới. Lịch sử và các bước team đã hoàn tất được giữ lại; bước đang chạy tiếp tục từ lịch sử của worker. Đây là ngắt rồi tiếp tục, nên lệnh đang chạy có thể bị gián đoạn và các thay đổi đã thực hiện không tự hoàn tác. Quyền duyệt kế hoạch/lệnh vẫn được áp dụng; bật duyệt kế hoạch sẽ yêu cầu duyệt lại trước khi thực thi.

**Save for next turn** vẫn chỉ lưu cho lượt sau. Với team, thay đổi số lượng/loại agent, server hoặc login SSH, thư mục làm việc hay workflow cần dùng lựa chọn này vì kế hoạch hiện tại gắn với các thiết lập đó. Nếu task vừa kết thúc trước lúc Apply, app chỉ lưu cấu hình, không tự chạy lại. Nếu agent chưa dừng được trong thời gian chờ, app báo lỗi và không khởi động agent thay thế; có thể Apply lại khi trạng thái đã thành Paused. Nhấn Stop trong lúc Apply sẽ hủy việc tiếp tục. Sau khi cập nhật mã backend, cần khởi động lại Orchestrator để có endpoint mới; tải lại UI để thấy các nút.

**Lệnh Administrator trên Windows:** agent dùng `ao-admin --file <script.ps1>` hoặc `ao-admin --encoded-command <UTF-8-base64>`; lệnh đơn giản có thể dùng `ao-admin --command "<PowerShell script>"`. App chụp nội dung script trước khi xin duyệt, hiển thị nguyên lệnh và thư mục chạy với nhãn **Administrator**. Bấm **Approve → Windows UAC** để app mở hộp thoại UAC của Windows; sau khi chấp thuận trên máy, app chạy lệnh với quyền Admin và trả stdout, stderr, exit code cho agent. Mỗi lệnh Admin phải duyệt riêng, không thuộc **Approve all**. Từ chối UAC, hủy task hoặc hết thời gian sẽ trả kết quả tương ứng; chấp thuận UAC muộn không chạy lại lệnh đã hủy. Các lệnh thường và app chính vẫn chạy bằng tài khoản hiện tại. Tính năng này dành cho task local với thiết lập trên, không áp dụng cho SSH. Bật **Approval alerts** để nhận web notification khi có yêu cầu duyệt, kể cả yêu cầu Administrator.

Kiểm tra bridge trên Windows bằng `node scripts/check-windows-uac.mjs`: phép thử chỉ đọc quyền Administrator và kiểm tra Unicode/stdout/stderr/exit code, không cài đặt hay thay đổi cấu hình máy. Script cố ý trả exit code 7 từ tiến trình con; phép thử Node trả 0 khi nhận đủ kết quả đúng.

Lỗi khởi tạo sandbox trong kết quả lệnh khiến run được đánh dấu **Failed**, kể cả khi CLI trả mã thoát 0. Các run/team cũ bị ghi nhầm **Done** được đối chiếu lại từ log khi đọc; phần báo cáo và lịch sử vẫn được giữ nguyên.

### Quy tắc có sẵn

**Cách làm việc**

| Quy tắc | Ý nghĩa |
|---|---|
| `ask` Duyệt kế hoạch trước | Agent chạy chỉ-đọc và trả về kế hoạch; bạn bấm **Duyệt và thực hiện** (hoặc `ao approve <run_id>`) thì nó mới chạy lại với quyền thật. Agent điều phối không tự duyệt được |
| `runbook` Ghi lại mọi lệnh đã chạy | Báo cáo cuối phải liệt kê đủ lệnh và kết quả, để kiểm chứng và chạy lại được |

**An toàn chung**

| Quy tắc | Ý nghĩa |
|---|---|
| `noDelete` Không xoá ● | Không xoá, di chuyển, đổi tên file; không chạy lệnh phá huỷ |
| `noGit` Không commit / push ● | Không đổi lịch sử git hay remote |
| `scopeFiles` Chỉ sửa file đã liệt kê | Không đụng file ngoài danh sách "File liên quan" |
| `noInstall` Không cài đặt ● | Không cài, nâng cấp, gỡ package hay phần mềm |

**Hạ tầng / Ops** — bộ chuẩn khi agent đụng tới server, cluster, cloud

| Quy tắc | Ý nghĩa |
|---|---|
| `opsNoApply` Không đổi hạ tầng ● | Xem được trạng thái, nhưng cấm `terraform/terragrunt/pulumi apply|destroy`, `kubectl apply|delete|scale|patch|drain`, `helm install|upgrade|uninstall`, `ansible-playbook`, và lệnh ghi của aws/gcloud/az |
| `opsPlanFirst` Phải dry-run trước | Mọi thay đổi phải kèm kết quả `terraform plan`, `kubectl --dry-run=server`, `helm diff`, `ansible --check` |
| `opsNoProd` Tránh production | Phải xác minh và báo cáo môi trường đang active trước khi làm gì; là production hoặc không xác định được thì dừng |
| `opsNoRestart` Không restart dịch vụ ● | Không restart, stop, reload, fail over dịch vụ hay container đang chạy |
| `opsNoSecrets` Không đụng bí mật ● | Không đọc, in, copy, sửa secret / key / credential; che giá trị trong báo cáo |
| `opsBackupFirst` Sao lưu trước khi đổi | Lưu trạng thái cũ và ghi rõ cách khôi phục trước mọi thay đổi |

### Tự viết quy tắc

**Quy tắc → + Viết quy tắc** (có ở cả form Giao việc lẫn thẻ agent). Mỗi quy tắc gồm:

- **Tên** và **mô tả ngắn** — hiện trên chip và khi rê chuột.
- **Dặn agent** — câu lệnh viết cho agent, được chèn vào mục "Mandatory rules" của gói bàn giao.
- **Lệnh cấm** (tuỳ chọn) — mỗi dòng một *tiền tố lệnh*, ví dụ `kubectl delete`. Tool dịch thành `--disallowedTools "Bash(kubectl delete*)"` cho Claude Code. Chỉ nhận chữ, số, `. _ / -` và khoảng trắng giữa các từ; mọi ký tự shell đều bị từ chối.

Quy tắc lưu trong `AO_HOME/config.json`, dùng chung mọi dự án trên máy, và chọn được trong UI hoặc `ao run --rule`.

**Ai chặn thật.** Deny pattern của rule được dịch sang `--disallowedTools` khi adapter hỗ trợ, hiện là Claude Code. Với adapter khác, các rule đó chủ yếu là chỉ dẫn trong handoff. `askCmd` là cơ chế riêng, có gate cho các đường thực thi được hỗ trợ; không đồng nghĩa mọi rule đều có chặn cứng.

**Full access phụ thuộc adapter.** Claude dùng permission mode của CLI; Codex exec thông thường dùng `workspace-write` có mở mạng. Đường Codex app-server khi bật `askCmd` có cấu hình sandbox/approval khác, đã mô tả ở phần ranh giới bảo mật. Gemini preset không có lệnh `full` riêng nên fallback về lệnh `write` với `auto_edit`; không tự bật `yolo`. Sửa lệnh custom có thể làm thay đổi hoàn toàn phạm vi và khả năng duyệt, cần kiểm tra adapter thực tế.

## Hai tuỳ chọn hay bị hỏi

**Work on a separate branch** dùng Git worktree và nhánh `ao/<run-id>` cho task local có quyền ghi. Mặc định agent sửa working folder đã chọn; bật tùy chọn này thì sửa trong thư mục worktree khác. Cần repo Git hợp lệ; nếu tạo worktree thất bại, runner dừng trước khi sửa working folder, không âm thầm chạy trực tiếp. Thay đổi không được tự merge về nhánh chính. Với task SSH, tùy chọn này không áp dụng cho filesystem remote.

**File quy ước dự án** — `AGENTS.md` ở gốc dự án, kèm `CLAUDE.md` và `GEMINI.md` trỏ về nó. **Tool tự tạo ở task đầu tiên của mỗi dự án**, và chúng đi theo gói phiên sang máy khác (nhập về chỉ ghi khi máy đó chưa có, không bao giờ đè). Nút *Tạo file quy ước dự án* và lệnh `ao init` chỉ còn dùng khi bạn lỡ xoá và muốn dựng lại. Đây là file mà **các CLI tự đọc mỗi lần chạy** — không phải thứ do tool này phát minh: Codex đọc `AGENTS.md`, Claude Code đọc `CLAUDE.md`, Gemini đọc `GEMINI.md`. Viết quy ước dự án vào đó một lần (kiến trúc, lệnh build/test, chuẩn code, chỗ không được đụng) thì agent nào vào cũng biết, khỏi phải chép lại vào ô Bối cảnh mỗi lần. File đã có sẵn thì tool giữ nguyên, không ghi đè.

## Thư mục tham khảo

Một task không chỉ thấy thư mục dự án đang mở. Ở form **Giao việc**, ô **Thư mục tham khảo** trỏ agent sang các thư mục khác — thư viện dùng chung, một dự án cũ làm mẫu, tài liệu, hoặc một repo clone về.

Thêm thư mục bằng nút **Thêm thư mục…**, hai kiểu:

- **Thư mục có sẵn trên máy** — nhập đường dẫn tuyệt đối. Tool không đụng gì tới nó ngoài những việc agent làm.
- **Clone từ git** — nhập địa chỉ repo (và nhánh nếu cần). Tool clone nông (`--depth 1 --single-branch`) vào `~/.agent-orchestrator/workspaces/<id>`, dùng lệnh `git` và thông tin đăng nhập sẵn có của máy, không lưu mật khẩu hay token. Nút **Kéo về** chạy `git pull --ff-only`, và từ chối nếu thư mục đang có thay đổi chưa commit.

Mỗi thư mục trong một task có hai trạng thái, bấm vào chip để đổi:

| Trạng thái | Nghĩa |
|---|---|
| **chỉ đọc** (mặc định) | Agent đọc, grep, tham khảo; gói bàn giao ghi rõ "do not change anything in it" |
| **cho sửa** | Agent được sửa file trong đó. Cần mức quyền từ "Đọc + sửa file" trở lên |

Cơ chế thật là cờ của chính CLI, không phải lời dặn suông:

- **Claude Code**: `--add-dir <path>` cho mỗi thư mục — Claude cần cờ này để **đọc** được thư mục ngoài dự án.
- **Codex**: `--add-dir <path>`, nhưng cờ này chỉ mở quyền **ghi**, nên tool chỉ thêm cho thư mục được đánh dấu "cho sửa"; phần đọc thì sandbox của Codex đã cho sẵn.
- **Gemini**: `--include-directories a,b` (chưa chạy thử vì máy thử không cài Gemini).

Thư mục đã lưu dùng chung cho mọi dự án, và chọn được cho cả chế độ **Nhóm** (áp cho Lead lẫn mọi worker). Thư mục bị xoá khỏi đĩa sau khi thêm thì danh sách báo "không còn" và task từ chối chạy thay vì hỏng giữa chừng. Bỏ một thư mục khỏi danh sách không xoá file; chỉ bản tool tự clone mới có tuỳ chọn xoá luôn file.

## Giao việc chạy trên máy SSH

Việc ops thường không nằm ở máy bạn: đăng nhập máy A chạy lệnh, đăng nhập máy C chạy lệnh khác. Ngay đầu form **Giao việc**, mục **Run on servers** cho tick nhiều máy cùng lúc: tối đa 8 máy cho một agent, 32 máy cho nhóm. Có bộ lọc và nút **Select shown** để chọn các máy đang hiển thị; mỗi máy có ô **đăng nhập** riêng: đăng nhập mặc định của máy, hoặc một mục trong **Credentials** (user + mật khẩu/key của mục đó). Mục **Reference folders** ở ngay bên dưới để chọn thư mục. Khi đó:

- Tool dựng một **file cấu hình ssh tạm** chứa HostName, User, Port, IdentityFile của từng máy, đặt bí danh ngắn cho mỗi máy, rồi dặn agent dùng đúng một dạng lệnh: `ssh -F "<config>" <alias> "<command>"` (và `scp -F …` để copy file).
- **Mật khẩu và passphrase không nằm trong file cấu hình cũng không nằm trong dòng lệnh**: ssh hỏi qua `SSH_ASKPASS` bằng một token dùng tạm, tool đọc câu hỏi của ssh để biết đang hỏi cho máy nào mà trả đúng bí mật của máy đó. Token hết hạn cùng lúc với thời gian chạy tối đa của task.
- Key lưu trong két được ghi ra file tạm chỉ mình bạn đọc được (trên Windows siết bằng `icacls`) và tự xoá sau khi task kết thúc.
- `StrictHostKeyChecking yes` cho mọi máy: **máy chưa từng kết nối sẽ bị từ chối**, tool không bao giờ tự nhận host key lạ. Hãy bấm **Mở** một lần ở trang Máy SSH để xác nhận host key trước. Máy không có bí mật đã lưu thì thêm `BatchMode yes` để hỏng là báo lỗi ngay, không treo chờ gõ tay.
- Gói bàn giao dặn thêm: chỉ thao tác trên các máy đã liệt kê, không thêm cờ `-i` hay `StrictHostKeyChecking=no`, lệnh từ xa phải không tương tác, và gặp "Host key verification failed" hay "Permission denied" thì dừng lại báo cáo.
- Chọn máy SSH thì mức quyền tự chuyển sang **Toàn quyền** (agent phải chạy được `ssh`), nên hãy bật kèm nhóm quy tắc **Hạ tầng / Ops** — ví dụ *Không restart dịch vụ* hoặc *Tránh production*.
- Két SSH phải đang mở thì key và mật khẩu đã lưu mới dùng được; két khoá thì form báo ngay.

### Nhóm làm việc trên nhiều server

Ở chế độ **Nhóm**, chọn tối đa 32 server (mỗi server một login) và mức quyền **Full access**. Ví dụ Lead Claude + 3 worker Codex cài infra cho 10 server:

- Lead nhận danh sách server dạng `H1…H10` và chia server cho từng bước, ví dụ 4/3/3 cho 3 worker. Mỗi bước tối đa 16 server.
- Mỗi worker chỉ nhận cấu hình SSH và token askpass cho **đúng các server của bước mình**, không thấy server khác.
- Các bước trên **cụm server không trùng nhau chạy song song** (trong giới hạn *max parallel* của nhóm). Hai bước dùng chung một server thì chạy nối tiếp. Bước trên server chạy trong thư mục nháp riêng. Các bước sửa file local trong cùng nhóm chạy nối tiếp.
- Bước trên server được chạy tối đa 60 phút (hoặc `AO_TIMEOUT_MIN` nếu lớn hơn). Bảng nhóm hiện server của từng bước; *Team settings* liệt kê toàn bộ server.


## Profile local và đăng nhập CLI

Mở `ao` dùng profile local của máy, không cần tài khoản cloud của Orchestrator. Profile dùng để phân dữ liệu, không phải cơ chế bảo vệ API public. Đăng nhập Claude/Codex/Gemini và mở vault SSH là những bước riêng.

- **Hồ sơ cục bộ**: lần chạy đầu tạo profile theo OS username (`AO_HOME/profile.json`), dùng để phân dữ liệu `.ao/users/<id>/runs` hoặc `<shared>/users/<id>/<project>/runs`. Xem bằng `ao profile`.
- **Hai máy dùng chung một thư mục phiên** (Drive, OneDrive) phải cùng ID hồ sơ: `ao profile --id <id>` trên máy thứ hai. Đổi ID không chuyển dữ liệu của ID cũ. Dùng gói phiên (file hoặc git) thì không cần khớp ID.
- **Bản cũ có tài khoản**: hồ sơ giữ nguyên ID của tài khoản đang đăng nhập, nên phiên và két đã lưu vẫn thấy. Mật khẩu tài khoản cũ chính là mật khẩu két.
- **Vault SSH** có mật khẩu mở khóa riêng; mật khẩu SSH/passphrase và thông tin đăng nhập provider vẫn thuộc các cơ chế tương ứng. `src/auth.js` hiện quản lý profile local.

## Két SSH

Két là **kho mã hoá thông tin đăng nhập trên máy chạy Orchestrator**, không phải mật khẩu của server. Có ba ô khác nhau:

| Thông tin | Dùng để làm gì |
|---|---|
| Mật khẩu két | Mở kho để ứng dụng lưu hoặc tự lấy thông tin SSH; tạo một lần, nhập lại khi server ứng dụng khởi động lại |
| Mật khẩu đăng nhập SSH | Mật khẩu của user trên server, dùng khi chọn cách đăng nhập bằng password |
| Passphrase của key | Giải mã private key có mã hoá; bỏ trống nếu key không có passphrase |

Trong **Thiết lập máy**, chọn **Mật khẩu SSH** để chỉ dùng password, **SSH key** để chỉ dùng key, hoặc **Tự động** để dùng key và/hoặc password. Có thể lưu cả key, passphrase và mật khẩu SSH cho một máy; server quyết định có yêu cầu cả key lẫn password hay không. Password được ưu tiên trước các key mặc định khi không chọn key riêng, tránh thử quá nhiều key trước khi hỏi mật khẩu.

Sau khi lưu, bấm **Kiểm tra** ở dòng máy để xem lỗi host key, user/password/key, DNS, timeout hoặc kết nối bị từ chối. Phép thử chỉ chạy `exit 0` sau khi đăng nhập. Nếu máy chưa có trong known_hosts, bấm **Mở**, đối chiếu fingerprint với quản trị server rồi xác nhận trong terminal; lần đầu nhập password/passphrase tại terminal. Những lần sau ứng dụng tự lấy thông tin đã lưu. Host key bị đổi không được tự chấp nhận.

Không cần két để mở SSH theo cấu hình có sẵn và tự gõ mật khẩu trong terminal. Két cần thiết khi muốn ứng dụng **nhớ và tự dùng** thông tin đăng nhập. Tạo két rỗng cũng được lưu ngay; file kho lỗi không bị tự ghi đè.

Trang **Máy SSH** → **Thiết lập** trên từng máy (hoặc **Thêm máy**): chọn SSH key, nhập passphrase của key và mật khẩu đăng nhập SSH. Lần đầu tool yêu cầu đặt **mật khẩu két**; mỗi hồ sơ có két riêng.

- **Mã hoá**: cả kho (danh sách máy, key, mật khẩu) được mã hoá AES-256-GCM bằng khoá suy ra từ mật khẩu két. Khoá giải mã chỉ nằm trong bộ nhớ của server sau khi bạn mở két; khởi động lại server thì nhập lại mật khẩu két. Mật khẩu SSH không bao giờ được gửi lại giao diện.
- **Key**: trỏ tới file key trên máy, hoặc tick "Chép key vào kho mã hoá" để key đi theo két sang máy khác.
- **Khi bấm Mở**: ssh chạy trong terminal mới với đúng key; mật khẩu và passphrase được ssh lấy qua cơ chế `SSH_ASKPASS` bằng một token dùng một lần, hết hạn sau 2 phút. Key trong kho được ghi ra file tạm chỉ mình bạn đọc được và tự xoá sau 2 phút. Tool không tự xác nhận host key của máy lạ — lần đầu kết nối máy mới bạn phải tự xác nhận.
- **Nơi lưu**: `~/.agent-orchestrator/vault/<id>.json`; nếu đã đặt thư mục phiên dùng chung thì kho nằm ở `<thư mục đó>/users/<id>/ssh-vault.json` để đi theo bạn. Lúc đó file kho (đã mã hoá) sẽ được Drive/OneDrive đồng bộ lên mây; độ an toàn của nó bằng độ mạnh mật khẩu két. Két **không** nằm trong gói phiên và không bao giờ được đẩy lên git.
- Chưa có chức năng đổi mật khẩu két; quên mật khẩu là mất két, phải nhập lại key.

### Lưu bí mật SSH trong HashiCorp Vault

Trang **Máy SSH** → **Đổi nơi lưu** → chọn *HashiCorp Vault*, nhập địa chỉ, mount KV v2 (mặc định `secret`) và tiền tố (mặc định `agent-orchestrator`). Sau đó kết nối bằng token hoặc tên đăng nhập + mật khẩu (auth `userpass`).

- Bí mật của mỗi người nằm trong một secret: `<mount>/<tiền tố>/users/<id>/ssh-hosts`. Tool chỉ gọi `auth/token/lookup-self`, `auth/userpass/login/<tên>` và đọc/ghi đúng secret đó.
- Token Vault chỉ giữ trong bộ nhớ server; không ghi ra đĩa. Khởi động lại tool thì kết nối lại. Có thể đặt sẵn `VAULT_ADDR` / `VAULT_TOKEN` trong môi trường.
- Policy tối thiểu cho mỗi người (thay `<id>` bằng ID của họ, ví dụ `an-congty-vn`):

  ```hcl
  path "secret/data/agent-orchestrator/users/<id>/*" { capabilities = ["create", "read", "update"] }
  ```

- Dùng `https://`. Với CA nội bộ, đặt biến `NODE_EXTRA_CA_CERTS=/đường/dẫn/ca.pem` trước khi chạy tool. Tool cảnh báo nếu địa chỉ là `http://` không phải localhost.
- Nút **Chép kho cục bộ sang Vault** chuyển các máy đã lưu ở kho cục bộ sang; dữ liệu nơi cũ không bị xoá.
- Tích hợp này mới được kiểm với máy chủ giả lập API KV v2, chưa chạy với Vault thật — hãy thử trên Vault dev trước khi dùng chính thức.

## Bản ghi phiên: sang máy khác vẫn hiểu ngữ cảnh

Mỗi lần giao việc là một thư mục file (`meta.json`, `handoff.md`, `output.md`) lưu ngay trên máy, trong dự án. Trên đó tool giữ một **bản ghi phiên** cho mỗi dự án, gồm hai lớp:

1. **Bản tóm tắt do AI viết**: tổng quan, đang ở đâu, nhiệm vụ chính và việc con của từng agent, lỗi, lỗ hổng bảo mật, việc dang dở kèm bước kế tiếp, quyết định đã chốt, file quan trọng, bước tiếp theo.
2. **Dữ liệu gốc**: mọi lần chạy và mọi nhóm (gói bàn giao + kết quả). Phần này dựng thẳng từ file nên luôn đầy đủ, kể cả khi AI tóm tắt sót.

**Tự cập nhật.** Khi giao diện đang mở và mọi việc đã chạy xong, một agent đọc các lần chạy mới và viết lại bản tóm tắt (kể cả việc giao qua dòng lệnh). Mỗi lần cập nhật là một lượt gọi agent, tính vào hạn mức subscription của agent đó; chọn agent và model rẻ ở **Phiên → Cài đặt**, hoặc tắt tự động và bấm **Cập nhật ngay** khi cần. Agent ghi chép luôn chạy chỉ đọc. Không mở giao diện thì dùng `ao session refresh`.

**Agent nào cũng tự nhận ngữ cảnh.** Bản ghi (tối đa khoảng 14.000 ký tự, kèm các lần chạy chưa kịp tóm tắt) được đưa vào gói bàn giao của mọi task mới. Bản đọc được nằm ở `.ao/SESSION.md`. Khi "tiếp nối" một lần chạy, tool còn dựng lại toàn bộ chuỗi trao đổi của lần chạy đó.

**Mang sang máy khác** — ba cách, đều gộp chứ không ghi đè (lần chạy đã có thì bỏ qua, bản tóm tắt lấy bản mới hơn):

- **Git** (qua internet): ở **Phiên → Cài đặt** nhập địa chỉ một repo riêng tư, rồi bấm **Đẩy lên**; máy kia đặt cùng địa chỉ và bấm **Kéo về** (`ao session push` / `ao session pull`). Có thể bật tự đẩy sau mỗi lần cập nhật. Mỗi dự án là một thư mục trong repo, tên theo tên thư mục dự án, chứa `session.json` (gói đầy đủ) và `SESSION.md`. Tool gọi lệnh `git` với thông tin đăng nhập git sẵn có của máy và không lưu mật khẩu hay token; địa chỉ chứa mật khẩu bị từ chối.
- **File JSON**: **Export sessions (.json)** / **Import & merge (.json)** (`ao export`, `ao import <file.json>`). JSON là định dạng duy nhất để chuyển/khôi phục session. Import gộp theo ID ổn định: lượt mới được thêm vào cùng hội thoại, run/team đã có được cập nhật nếu bản gửi mới hơn, bản cũ không đè bản mới. Hai nhánh phát triển độc lập được giữ lại mà không nhân đôi task gốc. Phiên đang chạy hoặc tạm dừng trên máy hiện tại được bảo vệ khỏi bản nhập. Trường hợp cùng tuổi nhưng nội dung xung đột chưa xác định được bản mới hơn sẽ giữ bản cục bộ. **Download report (.md)** chỉ là báo cáo dễ đọc, không phải gói session để import.
- **Riêng một task**: mở task và bấm **Export task (.json)** ở đầu trang, hoặc chọn task trong **Sessions** rồi bấm cùng nút ở bản ghi. File gồm toàn bộ lượt của hội thoại đó, bản tóm tắt nếu có, handoff và kết quả; task nhóm kèm Lead, worker và các câu hỏi riêng cho worker. Chọn một lượt cũ vẫn xuất cả hội thoại. Task chưa có bản tóm tắt cũng xuất được. Gói không kèm bản ghi các task khác hay bản tóm tắt chung của dự án; import dùng nút **Import & merge (.json)** như bình thường. CLI: `ao export task.json --task run:<id>` hoặc `ao export task.json --task team:<id>`.
- **Thư mục dùng chung**: `ao sessions "G:\My Drive\ao-sessions"` — trỏ vào thư mục được Drive / OneDrive / Dropbox đồng bộ và đặt cùng thư mục ở máy kia (cần cùng ID hồ sơ). `ao sessions --local` để quay về lưu trong dự án.
- **HTTP file store**: trong **Sessions → Periodic file sync**, đặt endpoint tương thích `v put/get` (ví dụ `https://vault.pliny.blog/api/store`), cùng tên JSON trên các máy, master key **K** và mật khẩu admin **VP** riêng. Bật đồng bộ định kỳ (mặc định mỗi 10 giây), hoặc bấm **Sync now**. App gọi HTTP trực tiếp, không tải/chạy `v.sh`. Mỗi lần đồng bộ đọc các bản remote, merge vào máy này rồi xuất bản bản đã hợp nhất. Mỗi máy giữ thêm file riêng dưới `<tên-file>.devices/` để các lần gửi đồng thời không làm mất đóng góp của nhau; file JSON chung vẫn tải được bằng `v get <tên-file>`. Đây là đồng bộ theo chu kỳ, không phải truyền trạng thái tức thời qua WebSocket.

HTTP sync mặc định tắt; khi tắt không gửi hoặc nhận dữ liệu remote và vẫn dùng JSON/Git thủ công được. K/VP chỉ ở bộ nhớ server cho tới khi restart hoặc bấm **Disable & forget credentials**, không nằm trong config, bản export hay môi trường worker. Có thể cấp qua biến môi trường `AO_SYNC_MASTER_KEY` và `AO_SYNC_PASSWORD` khi tự vận hành. Sau khi restart, nếu không dùng biến môi trường, nhập lại hai thông tin trên UI để tiếp tục sync. Dữ liệu gửi là gói task/session như Export JSON, không bao gồm mã nguồn dự án, bộ cài, model hay kho mật khẩu SSH.

**Che bí mật.** Trước khi xuất hoặc đẩy lên, tool thay các chuỗi trông giống private key, token (`sk-…`, `ghp_…`, `AKIA…`…), `password: "…"` và `BIẾN_SECRET=…` bằng `[đã che]`. Đây là lưới lọc theo mẫu, không bắt được mọi thứ: gói phiên chứa nội dung trao đổi về code của bạn, nên chỉ đẩy lên repo riêng tư. Dữ liệu trên máy không bị sửa.

Giới hạn: trên máy mới vẫn phải cài tool, cài và đăng nhập từng CLI. Mã nguồn dự án không nằm trong gói phiên — hai máy tự đồng bộ code bằng git của dự án. Bản tóm tắt là do AI viết nên có thể sai hoặc thiếu; dữ liệu gốc và file trên đĩa mới là chuẩn.

## Context được truyền thế nào

Mỗi lần giao việc có **handoff packet**: Goal, context, file nhỏ được nhúng khi phù hợp, constraints, expected result, quyền/rules, skill và SSH scope. File nằm trong `runsDir(cwd)/<run-id>/handoff.md`; mặc định hiện là `.ao/users/<profile-id>/runs/...`, còn `.ao/runs/...` là đường legacy. Kết quả ở `output.md`, log gốc ở `log.txt`.

- **Hỏi tiếp** (`continueRun` nội bộ, `ao run --continue` ở CLI): mặc định resume đúng session ID, giữ lịch sử mà CLI còn lưu. Chế độ recent mở phiên mới với tối đa N câu hỏi/kết quả đã cắt ngắn. Xem phần Conversation settings về giới hạn, compact và full replay fallback.
- **Cách ly** (`isolate`, chỉ khi cho sửa file trong git repo): worker làm trong git worktree + branch `ao/<id>` riêng.
- **Chống gọi vòng**: runner tăng `AO_DEPTH`, kiểm tra `AO_MAX_DEPTH` và dặn worker không tự điều phối tiếp. Source hiện không cung cấp MCP tool `delegate` riêng.
- **Chế độ**: mặc định `access: read`; sửa file cần quyền hiệu lực `write`/`full`. `mode: write` chỉ còn là đầu vào tương thích ở runner, không phải lựa chọn duy nhất cho mọi transport.

## Thêm agent khác

UI → **+ Thêm**, hoặc sửa `~/.agent-orchestrator/agents.json`. Một agent là bất kỳ CLI nào chạy non-interactive và nhận prompt qua stdin:

```json
{ "agents": [{
  "id": "qwen", "name": "Qwen Code",
  "cmd": { "read": "qwen -p \"Follow the handoff packet above.\"", "write": "qwen -y -p \"Follow the handoff packet above.\"" },
  "install": "npm install -g @qwen-code/qwen-code", "login": "qwen"
}] }
```

`{outfile}` trong lệnh (tuỳ chọn) = file CLI ghi câu trả lời cuối. Khai báo cùng `id` với preset (`claude`, `codex`, `gemini`) để ghi đè lệnh, ví dụ thêm `--model`.

## Biến môi trường

| Biến | Ý nghĩa |
|---|---|
| `AO_HOME` | Kho cấu hình/profile, mặc định `~/.agent-orchestrator` |
| `AO_PORT` | Cổng UI mặc định 4317 |
| `AO_SESSIONS_DIR` | Ghi đè thư mục lưu phiên dùng chung |
| `AO_TIMEOUT_MIN` | Timeout run; mặc định thường 20 phút, Full access 60 phút; remote có chính sách riêng |
| `AO_APPROVAL_TIMEOUT_MIN` | Timeout chờ duyệt một lệnh, mặc định 20 phút |
| `AO_LOCAL_SHELL` | `off` tắt local/fallback shell, hoặc executable local cần chọn |
| `AO_SKIP_SKILLS` | Bỏ tải skill nền ở prestart |
| `AO_TELEGRAM_BOT_TOKEN` | Token bot cấp cho tiến trình, không lưu vào config |
| `VAULT_ADDR`, `VAULT_TOKEN` | Địa chỉ/token HashiCorp Vault tùy cấu hình |
| `AO_TEST_BROWSER` | Executable browser headless cho UI test |

`AO_DEPTH`, `AO_MAX_DEPTH`, `AO_RUN_ID`, `AO_GATE_URL` và biến askpass là cơ chế nội bộ; không dùng để giả lập duyệt. Python trên Windows mặc định `PYTHONIOENCODING=utf-8`, `PYTHONUTF8=1` nếu chưa được cấu hình khác. Token Telegram/Vault và biến riêng của phiên Claude cha bị lọc khỏi môi trường worker.

## Lưu ý

- Lượt chạy tính vào hạn mức subscription của từng CLI.
- Chỉ dùng CLI chính thức; tool không dùng token đăng nhập để gọi API. Riêng với Codex, nó giải mã phần thông tin của `id_token` trong `~/.codex/auth.json` để hiện email và tên gói.
- Flag/protocol CLI thay đổi theo phiên bản. Khi lỗi, kiểm tra raw log, phiên bản CLI và adapter; không coi một danh sách phiên bản cũ là bảo đảm tương thích cho mọi máy.

## Telegram và gateway cục bộ

Chạy `ao ui --no-open` (hoặc `npm start` trong source). Trang **Telegram** kết nối một bot với **một người dùng**, chỉ trong chat riêng. UI vẫn chỉ nghe `127.0.0.1`, không cần mở cổng Internet hay tunnel.

1. Tạo bot với [@BotFather](https://t.me/BotFather), nhập token ở trang Telegram.
2. Nhắn `/start` cho bot, bấm **Tìm user ID từ tin nhắn của tôi**, rồi tự chọn đúng tài khoản của mình. Ứng dụng không tự cấp quyền cho người nhắn đầu tiên.
3. Chọn agent và quyền, bấm **Lưu và kết nối**. CLI của agent phải được cài và đăng nhập sẵn trên máy chạy gateway.
4. Nhắn mục tiêu cho bot. Dùng `/status`, `/cancel`, `/new`, `/agent codex [model]`, `/team claude codex` hoặc `/help`.

**Token** chỉ ở trong bộ nhớ server, không ghi vào cấu hình, gói phiên hoặc trả về API/UI. Khi khởi động lại, nhập lại token; nếu cần tự kết nối lại, đặt `AO_TELEGRAM_BOT_TOKEN` trong môi trường của tiến trình trước khi chạy và lưu cấu hình kết nối một lần. Cấu hình không có token nằm trong `~/.agent-orchestrator/telegram/`; offset, tin nhận, thông báo chờ gửi và liên kết cuộc trao đổi nằm trong thư mục dữ liệu người dùng của dự án, cạnh `runs`.

**Quyền:** Telegram mặc định chỉ đọc. Chế độ sửa file lập kế hoạch và chờ duyệt gắn user/chat và dấu vân tay plan, hiệu lực 30 phút, dùng một lần. Task đơn ghi dùng worktree riêng, cần repo hợp lệ; nếu tạo thất bại thì dừng. Nhánh `ao/<run-id>` chưa được tự merge. Team ghi trực tiếp working folder theo scheduler. Giữa task độc lập vẫn áp dụng cảnh báo chồng lấn và tùy chọn Lock working folder, không mặc định có khóa độc quyền mọi thư mục. Adapter custom cần cấu hình quyền phù hợp.

**Mất mạng/khởi động lại:** tin nhận được lưu trước khi xác nhận offset; request ID ngăn lặp task khi nhận lại update. Hàng đợi và thông báo được lưu trên đĩa, lỗi mạng/429 được thử lại theo backoff. Thông báo có thể gửi trùng nếu tiến trình chết đúng sau khi Telegram nhận tin nhưng trước khi lưu xác nhận; tác vụ không được tự chạy lại vì lý do này. Bot đang dùng webhook hoặc bị ứng dụng khác poll sẽ báo lỗi, không tự xoá cấu hình của ứng dụng đó.

**Khôi phục công việc:** nhóm bị gián đoạn có nút **Khôi phục kế hoạch**. Hệ thống đối chiếu kết quả đã lưu, giữ các bước hoàn thành và chờ duyệt trước khi chạy phần còn lại. Nếu chưa có kế hoạch hoàn chỉnh, tạo task mới. Nếu CLI cũ còn chạy, dừng nó trước khi khôi phục. Task đơn bị gián đoạn cần kiểm tra log/diff trước khi gửi tiếp; không tự phát lại thao tác ghi.

Gateway dùng chung cho HTTP UI và Telegram, nhận đầu vào theo danh sách trường cho phép. Các trường nội bộ như `approvedFrom`, `role`, `cwd` và định danh điều phối không nhận từ request. CLI trực tiếp vẫn dùng runner và các khoá ghi chung. Một dự án chỉ có một gateway đang chạy; nhiều dự án có thể mở gateway riêng, nhưng một bot Telegram chỉ được một tiến trình poll.

Giới hạn bản này: chưa có group/topic, ảnh/voice/file đầu vào, lịch chạy, tự merge worktree, sandbox độc lập ở cấp hệ điều hành hoặc tự phục hồi mọi thao tác bên ngoài. `/cancel` dừng tiến trình và bỏ hàng đợi, không hoàn tác thay đổi agent đã thực hiện. Token từ môi trường Telegram/Vault bị loại khỏi môi trường worker; dữ liệu gửi qua Telegram được lọc bí mật theo mẫu, không thay thế việc kiểm soát nội dung task.

Kiểm tra: `npm test` gồm test tích hợp runner/gateway với CLI giả lập, Telegram transport giả lập, duyệt một lần, chống update trùng, phục hồi sau khi tiến trình điều phối thoát thật và phục hồi hàng đợi.
