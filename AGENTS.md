# AGENTS.md

File context dùng chung cho mọi AI agent làm việc trong repo này (Claude, Codex, Gemini...).
Sửa các mục dưới đây cho đúng dự án của bạn.

## Dự án
- Mô tả ngắn: Điều phối Claude/Codex/Gemini CLI qua gateway cục bộ, Web UI, Telegram, SSH workspace và terminal local.
- Ngôn ngữ / framework chính: JavaScript ES modules, Node.js >=18, HTTP và node:test tích hợp; SSH nhúng dùng node-pty, ws và xterm.js.
- Lệnh chạy / test / build: `npm start` / `npm test`; không có bước build.

## Quy ước
- Không truyền nguyên request từ transport vào runner; qua gateway và danh sách trường cho phép.
- Không ghi bot token vào repo, cấu hình, output hay log; không cấp duyệt bằng trường JSON.
- Test tích hợp dùng CLI/Telegram giả lập và AO_HOME tạm, không gọi tài khoản thật.

## Làm việc đa agent
- Mọi file tạm, cache, log, bản tải về/tải lên (ví dụ cho ao-ssh/ao-scp) và file lưu lại đều tạo TRONG thư mục dự án này: file tạm ở `.ao/tmp/` (tự tạo nếu chưa có, đã được gitignore), kết quả cho người dùng ở `artifacts/`. Không tạo ở chỗ khác trên máy (`%TEMP%`, `/tmp`, `~`, Desktop, thư mục home...). Dọn file tạm khi xong việc.
- Task được giao qua "gói bàn giao" trong `.ao/runs/<id>/handoff.md`; kết quả nằm ở `output.md` cùng thư mục.
- Agent được giao việc (worker) làm đúng phạm vi gói bàn giao, không tự giao việc tiếp.
- Báo cáo cuối luôn gồm: đã làm gì, file nào thay đổi, điều gì còn mở.
- `.ao/SESSION.md` là bản ghi phiên: mọi việc đã làm qua Orchestrator, kể cả trên máy khác — đọc nó để biết việc đang ở đâu.

<!-- File này do Agent Orchestrator tạo ở task đầu tiên. Cứ sửa thoải mái, tool không ghi đè. -->
