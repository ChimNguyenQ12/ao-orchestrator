// Gốc cài đặt của Orchestrator + tạo file context dùng chung cho các agent.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const AGENTS_MD = `# AGENTS.md

File context dùng chung cho mọi AI agent làm việc trong repo này (Claude, Codex, Gemini...).
Sửa các mục dưới đây cho đúng dự án của bạn.

## Dự án
- Mô tả ngắn: (dự án làm gì)
- Ngôn ngữ / framework chính:
- Lệnh chạy / test / build:

## Quy ước
- (chuẩn code, cách đặt tên, những chỗ không được đụng vào...)

## Làm việc đa agent
- Mọi file tạm, cache, log, bản tải về/tải lên (ví dụ cho ao-ssh/ao-scp) và file lưu lại đều tạo TRONG thư mục dự án này: file tạm ở \`.ao/tmp/\` (tự tạo nếu chưa có, đã gitignore), kết quả cho người dùng ở \`artifacts/\`. Không tạo ở chỗ khác trên máy (\`%TEMP%\`, \`/tmp\`, \`~\`, Desktop...). Dọn file tạm khi xong việc.
- Task được giao qua "gói bàn giao" trong \`.ao/runs/<id>/handoff.md\`; kết quả nằm ở \`output.md\` cùng thư mục.
- Agent được giao việc (worker) làm đúng phạm vi gói bàn giao, không tự giao việc tiếp.
- Báo cáo cuối luôn gồm: đã làm gì, file nào thay đổi, điều gì còn mở.
- \`.ao/SESSION.md\` là bản ghi phiên: mọi việc đã làm qua Orchestrator, kể cả trên máy khác — đọc nó để biết việc đang ở đâu.

<!-- File này do Agent Orchestrator tạo ở task đầu tiên. Cứ sửa thoải mái, tool không ghi đè. -->
`;

export const CONTEXT_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];

// Tạo AGENTS.md + file trỏ tới nó cho Claude/Gemini. Không ghi đè file đã có.
export function initProject(cwd) {
  const files = { 'AGENTS.md': AGENTS_MD, 'CLAUDE.md': '@AGENTS.md\n', 'GEMINI.md': '@AGENTS.md\n' };
  const created = [];
  const skipped = [];
  for (const [name, body] of Object.entries(files)) {
    const f = path.join(cwd, name);
    if (fs.existsSync(f)) skipped.push(name);
    else {
      fs.writeFileSync(f, body);
      created.push(name);
    }
  }
  return { created, skipped };
}
