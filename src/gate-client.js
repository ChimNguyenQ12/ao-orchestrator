#!/usr/bin/env node
// Runs inside an agent's process tree when its task approves system-changing commands.
//   gate-client.js ssh [options] <alias> <command…>   → the Orchestrator runs it (after approval if needed)
//   gate-client.js scp [options] <src> <dst>          → same, for one copy between this computer and a server
//   gate-client.js hook                               → Claude PreToolUse hook for local shell commands
// It holds no credentials: it only knows the gate URL, which carries a per-run token.
import path from 'node:path';
import fs from 'node:fs';

const GATE = process.env.AO_GATE_URL || '';
const say = (text) => process.stderr.write(`[Orchestrator] ${text}\n`);

async function call(pathname, body) {
  const res = await fetch(GATE + pathname, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Gate HTTP ${res.status}`);
  return data;
}

async function settle(item, onWait) {
  const final = ['done', 'failed', 'denied', 'approved', 'cancelled'];
  let announced = false;
  while (!final.includes(item.status)) {
    if (item.status === 'pending' && !announced) { announced = true; onWait?.(item); }
    item = await call(`/wait/${item.id}?ms=25000`);
  }
  return item;
}

function parseSsh(args) {
  const withValue = new Set(['-F', '-o', '-p', '-l', '-i', '-E', '-c', '-m', '-b', '-e', '-S', '-O', '-Q', '-B', '-I']);
  const forbidden = new Set(['-L', '-R', '-D', '-J', '-W', '-w', '-A', '-N', '-f', '-M', '-X', '-Y']);
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    const flag = args[i].slice(0, 2);
    if (forbidden.has(flag)) throw new Error(`ssh ${flag} is not available here: only "ssh <alias> <command>" runs through the Orchestrator.`);
    if (withValue.has(flag) && args[i].length === 2) i++;
  }
  const host = args[i];
  if (!host) throw new Error('Usage: ssh <alias> "<command>"');
  return { host, command: args.slice(i + 1).join(' ') };
}

function parseScp(args) {
  const withValue = new Set(['-P', '-F', '-i', '-o', '-l', '-c', '-S', '-J']);
  const flags = [], files = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-') && files.length === 0) {
      if (withValue.has(a.slice(0, 2)) && a.length === 2) { i++; continue; }
      for (const ch of a.slice(1)) if ('rpqC'.includes(ch)) flags.push('-' + ch);
      continue;
    }
    files.push(a);
  }
  if (files.length !== 2) throw new Error('Usage: scp [-r] <source> <destination> (one source, one destination)');
  // Local paths become absolute so the Orchestrator copies the same file the agent meant.
  return { flags: [...new Set(flags)], args: files.map((f) => /^[A-Za-z]:[\\/]/.test(f) || !/^(?:[^@/:]+@)?[A-Za-z0-9._-]+:/.test(f) ? path.resolve(f) : f) };
}

async function remote(kind, args) {
  if (!GATE) { say('This shell is not connected to an Orchestrator command gate.'); return 2; }
  try {
    const body = kind === 'ssh' ? { kind, ...parseSsh(args) } : { kind, ...parseScp(args) };
    const item = await settle(await call('/request', body), (x) => say(`Waiting for your approval in the Orchestrator to run on ${x.where}: ${x.command}`));
    if (item.status === 'denied' && item.refused === 'read-only') { say(`Refused: this task is read-only on servers, so ${item.where} only runs read-only commands (${item.reason}). Do not retry, rephrase or work around it. List the command you wanted to run and why in your report; the user decides.`); return 126; }
    if (item.status === 'denied') { say(`The user denied this command on ${item.where}. Do not retry it; explain what you wanted to do instead.`); return 126; }
    if (item.status === 'cancelled') { say('The task ended before this command was approved.'); return 125; }
    if (item.stdout) process.stdout.write(item.stdout);
    if (item.stderr) process.stderr.write(item.stderr);
    return item.exitCode ?? (item.status === 'done' ? 0 : 1);
  } catch (error) { say(error.message); return 2; }
}

async function hook() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input = {};
  try { input = JSON.parse(raw); } catch {}
  const decision = (permissionDecision, permissionDecisionReason) =>
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason } }));
  const command = input.tool_input?.command;
  if (typeof command !== 'string') return decision('ask', 'Unrecognized shell tool input');
  try {
    const item = await settle(await call('/request', { kind: 'local', shell: input.tool_name === 'PowerShell' ? 'powershell' : 'bash', command }));
    if (item.status === 'approved') return decision('allow', item.auto ? 'Read-only command' : 'Approved by the user in the Orchestrator');
    return decision('deny', item.status === 'denied' ? 'The user denied this command. Do not retry it; explain what you wanted to do instead.' : 'The task ended before this command was approved.');
  } catch (error) { return decision('deny', `Command approval is unavailable: ${error.message}`); }
}

async function administrator(args) {
  if (!GATE) { say('This command needs an Orchestrator task with Full access, command approval and writable This computer scope.'); return 2; }
  try {
    if (args.length !== 2 || !['--command', '--file', '--encoded-command'].includes(args[0])) throw new Error('Usage: ao-admin --command "<PowerShell script>", --file <script.ps1>, or --encoded-command <UTF-8 base64>');
    let command = args[1];
    if (args[0] === '--encoded-command') {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(command)) throw new Error('Use valid UTF-8 base64 for --encoded-command.');
      command = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(command, 'base64'));
    }
    if (args[0] === '--file') {
      const file = path.resolve(command);
      if (fs.statSync(file).size > 80_000) throw new Error('Administrator script is too large.');
      command = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    }
    if (!command.trim() || command.length > 20_000) throw new Error('Administrator commands must contain 1–20000 characters.');
    const item = await settle(await call('/request', { kind: 'admin', shell: 'powershell', command }),
      x => say(`Waiting for Administrator approval in the Orchestrator, then Windows UAC on this computer: ${x.command}`));
    if (item.stdout) process.stdout.write(item.stdout);
    if (item.stderr) process.stderr.write(item.stderr);
    if (item.status === 'denied') { say('The user denied Administrator execution. Do not retry it.'); return 126; }
    if (item.status === 'cancelled') { say('Administrator execution or Windows UAC was cancelled. Do not retry it.'); return 125; }
    return item.exitCode ?? (item.status === 'done' ? 0 : 1);
  } catch (error) { say(error.message); return 2; }
}

const [kind, ...args] = process.argv.slice(2);
if (kind === 'hook') await hook();
else if (kind === 'admin') process.exitCode = await administrator(args);
else if (kind === 'ssh' || kind === 'scp') process.exitCode = await remote(kind, args);
else { say('Usage: gate-client.js ssh|scp|hook|admin …'); process.exitCode = 2; }
