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

const HELP = `Agent Orchestrator v${version} — coordinate AI agents through their subscription-signed-in CLIs

Usage:
  ao [ui] [--port 4317] [--no-open]   Open the web dashboard for the current folder
  ao agents                           List agents and their status
  ao run <agent> "<goal>"             Assign work from the command line
        [--access read|write|full] [--rule ask,noDelete,noGit,scopeFiles,noInstall]
        [--model name] [--isolate] [-f file]... [--context "..."] [--continue <run_id>]
  ao approve <run_id>                 Approve the plan of a "plan first" run and carry it out
  ao session                          Print the session record (AI summary: tasks, errors, vulnerabilities, unfinished work)
  ao session refresh [key] [--rebuild]  Let the AI update the task records (key: run:<id> | team:<id>; --rebuild: rewrite from scratch)
  ao session push | pull              Push / pull the session package to / from the configured git repository
  ao export [file.json] [--task run:<id>|team:<id>]  Export every session, or a single task
  ao import <file.json>               Merge sessions in, keeping existing history and skipping duplicate IDs
  ao profile [name] [--id id]         Show / change the local profile (its ID names the session folder)
  ao sessions [folder | --local]      Show / set a shared session folder (Drive, OneDrive...)
  ao init                             Create AGENTS.md + CLAUDE.md + GEMINI.md with shared context
`;

// SSH_ASKPASS helper: ssh calls it with its prompt; the answer comes from the server through a one-time token.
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
  console.error(`▶ ${agent.name} is running… (run ${run.id} · ${accessLabel(run.meta.policy.ranAs)}${run.meta.policy.rules.length ? ' · ' + run.meta.policy.rules.map(ruleLabel).join(', ') : ''})`);
  for (const { title, directory } of run.meta.directoryOverlaps || []) {
    console.error(`⚠ ${title || 'Another task'} may also edit files in ${directory}. Both tasks run in parallel.`);
  }
  const meta = await run.done;
  console.log(readRun(process.cwd(), run.id).output);
  console.error(`■ ${meta.status}${meta.branch ? ` · branch ${meta.branch}` : ''} · run ${run.id}`);
  if (meta.awaitingApproval && meta.status === 'done') console.error(`This is only the plan; nothing has changed yet. Approve it to carry it out: ao approve ${run.id}`);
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
      console.log(`Agent Orchestrator is already running: ${link}`);
      if (!flags.noOpen) openUi(link);
    } else {
      console.error(`Orchestrator is already running for this project${error.owner?.pid ? ` (PID ${error.owner.pid})` : ''}. Use the address it printed when it started.`);
      process.exitCode = 1;
    }
  }
} else if (cmd === 'agents') {
  for (const a of await agentsWithStatus({ force: true })) {
    const s = !a.status.installed ? `not installed  → ${a.install}` : a.status.auth === 'no' ? `not signed in  → ${a.login}` : 'ready';
    console.log(`${a.id.padEnd(10)} ${a.name.padEnd(14)} ${s}`);
  }
} else if (cmd === 'run') {
  const [agentId, ...goal] = pos;
  const agent = getAgent(agentId || '');
  if (!agent || !goal.length) {
    console.error('Usage: ao run <agent> "<goal>" [--access read|write|full] [-f file]');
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
      from: 'you (via the CLI)',
    });
    await follow(run, agent);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'approve') {
  try {
    const meta = readRun(process.cwd(), pos[0] || '')?.meta;
    const agent = meta && getAgent(meta.agent);
    if (!agent) throw new Error('Run not found. Usage: ao approve <run_id>');
    await follow(approveRun(process.cwd(), pos[0], agent), agent);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'export') {
  try {
    if (pos[0] && path.extname(pos[0]).toLowerCase() !== '.json') {
      throw new Error('Session packages use the .json format. Usage: ao export session.json');
    }
    const bundle = exportSession(process.cwd(), { key: flags.task });
    const taskSuffix = bundle.scope ? '-' + bundle.scope.key.replace(':', '-') : '';
    const file = path.resolve(pos[0] || `ao-session-${bundle.project}${taskSuffix}.json`);
    fs.writeFileSync(file, JSON.stringify(bundle));
    console.log(`Exported the session package (${bundle.runs.length} runs, ${bundle.teams.length} teams${bundle.record.summary || Object.keys(bundle.tasks).length ? ', with summary' : ', no summary yet'}) → ${file}`);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'import') {
  try {
    const r = importSession(process.cwd(), fs.readFileSync(path.resolve(pos[0] || ''), 'utf8'));
    console.log(`Merged ${r.added} new runs and ${r.teams} teams; updated ${r.updated || 0} existing runs and ${r.updatedTeams || 0} teams; skipped ${r.skipped} copies that were not newer${r.record ? '; summary updated' : ''}.`);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'session') {
  const cwd = process.cwd();
  try {
    if (pos[0] === 'refresh') {
      console.error('Asking the AI to update the session record…');
      const r = await refreshSession(cwd, { rebuild: flags.rebuild, key: pos[1] });
      console.log(`Updated the record of ${r.updated} tasks → ${sessionInfo(cwd).file}${r.errors.length ? `\nErrors: ${r.errors.join('\n')}` : ''}`);
    } else if (pos[0] === 'push') {
      const r = await pushSession(cwd);
      console.log(`Pushed ${r.runs} runs and ${r.teams} teams.${r.merged ? ` Received ${r.merged.added} runs and updated ${r.merged.updated || 0} runs and ${r.merged.updatedTeams || 0} teams from other machines.` : ''}`);
    } else if (pos[0] === 'pull') {
      const r = await pullSession(cwd);
      console.log(`Pulled ${r.added} new runs and ${r.teams} teams; updated ${r.updated || 0} existing runs and ${r.updatedTeams || 0} teams${r.record ? '; newer summary' : ''}.`);
    } else console.log(renderMarkdown(cwd));
    process.exit(0);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'profile' || cmd === 'whoami') {
  try {
    if (cmd === 'profile' && (flags.id || pos[0])) setProfile({ id: flags.id, name: pos[0] });
    const u = currentUser();
    console.log(`${u.name} (profile ID: ${u.id})`);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'sessions') {
  if (rest.includes('--local')) setConfig({ sessionsDir: '' });
  else if (pos[0]) {
    setConfig({ sessionsDir: pos[0] });
    const n = migrateLocalRuns(process.cwd());
    if (n) console.log(`Copied ${n} sessions of this project to the shared folder.`);
  }
  console.log(`This project's sessions are stored in: ${runsDir(process.cwd())}${getConfig().sessionsDir ? ' (shared folder)' : ' (in the project)'}`);
} else if (cmd === 'init') {
  const r = initProject(process.cwd());
  if (r.created.length) console.log(`Created: ${r.created.join(', ')}`);
  if (r.skipped.length) console.log(`Already present, left unchanged: ${r.skipped.join(', ')}`);
} else {
  console.log(HELP);
}
