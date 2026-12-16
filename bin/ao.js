#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { agentsWithStatus, getAgent } from '../src/agents.js';
import { startRun, readRun, approveRun, migrateLocalRuns, runsDir } from '../src/runner.js';
import { exportSession, importSession, refreshSession, pushSession, pullSession, renderMarkdown, sessionInfo } from '../src/session.js';
import { accessLabel, ruleLabel } from '../src/policy.js';
import { getConfig, setConfig } from '../src/config.js';
import { currentUser, setProfile } from '../src/auth.js';
import { ROOT, initProject } from '../src/setup.js';

const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const [cmd = 'ui', ...rest] = process.argv.slice(2);

function parse(argv) {
  const flags = { files: [] };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write') flags.access = 'write';
    else if (a === '--full') flags.access = 'full';
    else if (a === '--access') flags.access = argv[++i];
    else if (a === '--rule') (flags.rules ||= []).push(...String(argv[++i] || '').split(','));
    else if (a === '--isolate') flags.isolate = true;
    else if (a === '--no-open') flags.noOpen = true;
    else if (a === '--file' || a === '-f') flags.files.push(argv[++i]);
    else if (a === '--context') flags.context = argv[++i];
    else if (a === '--port') flags.port = Number(argv[++i]);
    else if (a === '--continue') flags.continueRun = argv[++i];
    else if (a === '--model' || a === '-m') flags.model = argv[++i];
    else if (a === '--rebuild') flags.rebuild = true;
    else if (a === '--id') flags.id = argv[++i];
    else if (a === '--task') flags.task = argv[++i] || '';
    else pos.push(a);
  }
  return { flags, pos };
}

const HELP = `Agent Orchestrator v${version} — điều phối nhiều AI agent qua CLI đăng nhập bằng subscription

Cách dùng:
  ao [ui] [--port 4317] [--no-open]   Mở bảng điều khiển web cho thư mục hiện tại
  ao agents                           Liệt kê agent và trạng thái
  ao run <agent> "<việc cần làm>"     Giao việc từ dòng lệnh
        [--access read|write|full] [--rule ask,noDelete,noGit,scopeFiles,noInstall]
        [--model tên] [--isolate] [-f file]... [--context "..."] [--continue <run_id>]
  ao approve <run_id>                Duyệt kế hoạch của một run "Duyệt trước khi làm" và cho thực hiện
  ao session                          In bản ghi phiên (AI tổng hợp: nhiệm vụ, lỗi, lỗ hổng, việc dang dở)
  ao session refresh [khoá] [--rebuild]  Cho AI cập nhật bản ghi của các task (khoá: run:<id> | team:<id>; --rebuild: viết lại từ đầu)
  ao session push | pull              Đẩy gói phiên lên / kéo về từ repo git đã cấu hình
  ao export [file.json] [--task run:<id>|team:<id>]  Xuất mọi phiên hoặc riêng một task
  ao import <file.json>               Gộp thêm phiên, giữ lịch sử hiện có và bỏ qua ID trùng
  ao profile [tên] [--id id]          Xem / đổi hồ sơ cục bộ (ID dùng để đặt tên thư mục phiên)
  ao sessions [thư-mục | --local]     Xem / đặt thư mục lưu phiên dùng chung (Drive, OneDrive...)
  ao init                             Tạo AGENTS.md + CLAUDE.md + GEMINI.md dùng chung context
`;

// Helper cho SSH_ASKPASS: ssh gọi với câu hỏi của nó; lấy câu trả lời từ server bằng token dùng một lần.
if (cmd === 'askpass') {
  try {
    const r = await fetch(`${process.env.AO_ASKPASS_URL}&prompt=${encodeURIComponent(rest.join(' '))}`);
    process.stdout.write((await r.text()) + '\n');
  } catch {}
  process.exit(0);
}

// ao-secret <name> [--user]: prints the saved password/token (or, with --user, its username) for the running task,
// without a newline so $(...) gets it exactly. The server re-checks the vault on every call: once locked, this fails.
if (cmd === 'secret') {
  const user = rest.includes('--user'), args = rest.filter((a) => a !== '--user'), name = args[0] || '';
  if (!process.env.AO_SECRET_URL) { process.stderr.write('ao-secret: this task has no saved secrets\n'); process.exit(2); }
  if (!name || args.length > 1 || name.startsWith('-')) { process.stderr.write('usage: ao-secret <name> [--user]\n'); process.exit(2); }
  try {
    const r = await fetch(`${process.env.AO_SECRET_URL}&name=${encodeURIComponent(name)}${user ? '&field=user' : ''}`);
    const text = await r.text();
    if (!r.ok) { process.stderr.write(`ao-secret: ${text}\n`); process.exit(1); }
    process.stdout.write(text);
    process.exit(0);
  } catch (e) {
    process.stderr.write(`ao-secret: cannot reach the Orchestrator (${e.cause?.code || e.message})\n`);
    process.exit(1);
  }
}

const { flags, pos } = parse(rest);

async function follow(run, agent) {
  console.error(`▶ ${agent.name} đang chạy… (run ${run.id} · ${accessLabel(run.meta.policy.ranAs)}${run.meta.policy.rules.length ? ' · ' + run.meta.policy.rules.map(ruleLabel).join(', ') : ''})`);
  for (const { title, directory } of run.meta.directoryOverlaps || []) {
    console.error(`⚠ ${title || 'Một task khác'} cũng có thể sửa file trong ${directory}. Hai task chạy song song.`);
  }
  const meta = await run.done;
  console.log(readRun(process.cwd(), run.id).output);
  console.error(`■ ${meta.status}${meta.branch ? ` · branch ${meta.branch}` : ''} · run ${run.id}`);
  if (meta.awaitingApproval && meta.status === 'done') console.error(`Đây mới là kế hoạch, chưa có gì thay đổi. Duyệt để thực hiện: ao approve ${run.id}`);
  process.exit(meta.status === 'done' ? 0 : 1);
}

if (cmd === 'ui') {
  const { startServer, runningUiLink, openUi } = await import('../src/server.js');
  const cwd = process.cwd(), port = flags.port || Number(process.env.AO_PORT) || 4317;
  // First start: fetch the public skills in the background, so the app opens right away.
  const { ensureSkillLibrary } = await import('../src/skill-library.js');
  const skillLog = ensureSkillLibrary();
  if (skillLog) console.log(`[ao] Downloading skills in the background (log: ${skillLog}).`);
  try {
    startServer({ cwd, port, version, open: !flags.noOpen });
  } catch (error) {
    if (error.code !== 'AO_LEASE_BUSY' || path.basename(error.file) !== 'gateway.lock') throw error;
    const link = await runningUiLink({ cwd, port, owner: error.owner });
    if (link) {
      console.log(`Agent Orchestrator đang chạy: ${link}`);
      if (!flags.noOpen) openUi(link);
    } else {
      console.error(`Dự án đang có một phiên Orchestrator${error.owner?.pid ? ` (PID ${error.owner.pid})` : ''}. Dùng địa chỉ đã in khi phiên đó khởi động.`);
      process.exitCode = 1;
    }
  }
} else if (cmd === 'agents') {
  for (const a of await agentsWithStatus({ force: true })) {
    const s = !a.status.installed ? `chưa cài     → ${a.install}` : a.status.auth === 'no' ? `chưa đăng nhập → ${a.login}` : 'sẵn sàng';
    console.log(`${a.id.padEnd(10)} ${a.name.padEnd(14)} ${s}`);
  }
} else if (cmd === 'run') {
  const [agentId, ...goal] = pos;
  const agent = getAgent(agentId || '');
  if (!agent || !goal.length) {
    console.error('Cách dùng: ao run <agent> "<việc cần làm>" [--write] [-f file]');
    process.exit(2);
  }
  try {
    const run = startRun({
      agent,
      cwd: process.cwd(),
      goal: goal.join(' '),
      context: flags.context,
      files: flags.files,
      access: flags.access || 'read',
      rules: flags.rules,
      isolate: flags.isolate,
      continueRun: flags.continueRun,
      model: flags.model,
      from: 'bạn (qua CLI)',
    });
    await follow(run, agent);
  } catch (e) {
    console.error(`Lỗi: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'approve') {
  try {
    const meta = readRun(process.cwd(), pos[0] || '')?.meta;
    const agent = meta && getAgent(meta.agent);
    if (!agent) throw new Error('Không tìm thấy run. Cách dùng: ao approve <run_id>');
    await follow(approveRun(process.cwd(), pos[0], agent), agent);
  } catch (e) {
    console.error(`Lỗi: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'export') {
  try {
    if (pos[0] && path.extname(pos[0]).toLowerCase() !== '.json') {
      throw new Error('Gói phiên dùng định dạng .json. Cách dùng: ao export session.json');
    }
    const bundle = exportSession(process.cwd(), { key: flags.task });
    const taskSuffix = bundle.scope ? '-' + bundle.scope.key.replace(':', '-') : '';
    const file = path.resolve(pos[0] || `ao-session-${bundle.project}${taskSuffix}.json`);
    fs.writeFileSync(file, JSON.stringify(bundle));
    console.log(`Đã xuất gói phiên (${bundle.runs.length} lần chạy, ${bundle.teams.length} nhóm${bundle.record.summary || Object.keys(bundle.tasks).length ? ', có bản tóm tắt' : ', chưa có bản tóm tắt'}) → ${file}`);
  } catch (e) {
    console.error(`Lỗi: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'import') {
  try {
    const r = importSession(process.cwd(), fs.readFileSync(path.resolve(pos[0] || ''), 'utf8'));
    console.log(`Đã gộp thêm ${r.added} lần chạy mới, ${r.teams} nhóm; cập nhật ${r.updated || 0} lần chạy và ${r.updatedTeams || 0} nhóm đã có; bỏ qua ${r.skipped} bản không mới hơn${r.record ? ', cập nhật bản tóm tắt' : ''}.`);
  } catch (e) {
    console.error(`Lỗi: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'session') {
  const cwd = process.cwd();
  try {
    if (pos[0] === 'refresh') {
      console.error('Đang cho AI cập nhật bản ghi phiên…');
      const r = await refreshSession(cwd, { rebuild: flags.rebuild, key: pos[1] });
      console.log(`Đã cập nhật bản ghi của ${r.updated} task → ${sessionInfo(cwd).file}${r.errors.length ? `\nLỗi: ${r.errors.join('\n')}` : ''}`);
    } else if (pos[0] === 'push') {
      const r = await pushSession(cwd);
      console.log(`Đã đẩy ${r.runs} lần chạy, ${r.teams} nhóm.${r.merged ? ` Nhận thêm ${r.merged.added} lần chạy và cập nhật ${r.merged.updated || 0} lần chạy, ${r.merged.updatedTeams || 0} nhóm từ máy khác.` : ''}`);
    } else if (pos[0] === 'pull') {
      const r = await pullSession(cwd);
      console.log(`Đã kéo về: ${r.added} lần chạy mới, ${r.teams} nhóm; cập nhật ${r.updated || 0} lần chạy và ${r.updatedTeams || 0} nhóm đã có${r.record ? ', bản tóm tắt mới hơn' : ''}.`);
    } else console.log(renderMarkdown(cwd));
    process.exit(0);
  } catch (e) {
    console.error(`Lỗi: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'profile' || cmd === 'whoami') {
  try {
    if (cmd === 'profile' && (flags.id || pos[0])) setProfile({ id: flags.id, name: pos[0] });
    const u = currentUser();
    console.log(`${u.name} (ID hồ sơ: ${u.id})`);
  } catch (e) {
    console.error(`Lỗi: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'sessions') {
  if (rest.includes('--local')) setConfig({ sessionsDir: '' });
  else if (pos[0]) {
    setConfig({ sessionsDir: pos[0] });
    const n = migrateLocalRuns(process.cwd());
    if (n) console.log(`Đã chép ${n} phiên của dự án này sang thư mục dùng chung.`);
  }
  console.log(`Phiên của dự án này lưu ở: ${runsDir(process.cwd())}${getConfig().sessionsDir ? ' (thư mục dùng chung)' : ' (trong dự án)'}`);
} else if (cmd === 'init') {
  const r = initProject(process.cwd());
  if (r.created.length) console.log(`Đã tạo: ${r.created.join(', ')}`);
  if (r.skipped.length) console.log(`Đã có sẵn, giữ nguyên: ${r.skipped.join(', ')}`);
} else {
  console.log(HELP);
}
