import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { cleanReasoningEffort } from './reasoning.js';

const validModel = (s) => typeof s === 'string' && /^[A-Za-z0-9._:/[\]-]{1,80}$/.test(s);

// ModelInfo from the official Agent SDK initialization response. Keep pinned IDs alongside aliases.
export function normalizeClaudeModels(rows) {
  const models = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!validModel(row?.value)) continue;
    const item = { id: row.value, name: String(row.displayName || row.value), source: 'cli', description: String(row.description || ''), resolvedModel: validModel(row.resolvedModel) ? row.resolvedModel : '' };
    if (row.supportsEffort === false || Array.isArray(row.supportedEffortLevels)) {
      item.reasoningEfforts = [...new Set(row.supportsEffort === false ? [] : row.supportedEffortLevels)]
        .filter(level => cleanReasoningEffort(level) && ['low', 'medium', 'high', 'xhigh', 'max'].includes(level)).map(id => ({ id, name: id }));
    }
    models.set(item.id, item);
    if (item.resolvedModel && !models.has(item.resolvedModel)) models.set(item.resolvedModel, { ...item, id: item.resolvedModel, resolvedModel: '' });
  }
  return [...models.values()];
}

// Metadata only: send an initialize control request, never a user prompt or an inference request.
// Protocol: anthropics/claude-agent-sdk-python, _internal/query.py; SDK supportedModels().
export function queryClaudeModels({ command = 'claude', cwd = os.tmpdir(), timeoutMs = 20_000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-claude-models-'));
  const settings = path.join(dir, 'settings.json'), mcp = path.join(dir, 'mcp.json');
  fs.writeFileSync(settings, JSON.stringify({ disableAllHooks: true }));
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: {} }));
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^(CLAUDECODE$|CLAUDE_PID$|CLAUDE_CODE_|CLAUDE_AGENT_SDK_)/.test(k)) delete env[k];
    const child = spawn(`${command} -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --disable-slash-commands --strict-mcp-config --mcp-config "${mcp}" --settings "${settings}" --tools ""`, { cwd, env, shell: true, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      child.stdin.end();
      // Stop the shell and its CLI child; a metadata query must never leave an agent running.
      if (child.pid && child.exitCode === null) {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
      }
      error ? reject(error) : resolve(result);
    };
    const timer = setTimeout(() => finish(new Error('Timed out waiting for the Claude CLI model list')), timeoutMs);
    child.stdin.on('error', () => {});
    child.stderr.resume();
    child.on('error', (e) => finish(e));
    child.on('close', () => {
      finish(new Error('Claude CLI did not return a model list through the SDK protocol'));
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let e;
      try { e = JSON.parse(line); } catch { return; }
      if (e.type !== 'control_response' || e.response?.request_id !== 'ao-models') return;
      const response = e.response;
      if (response.subtype === 'error') return finish(new Error('Claude CLI rejected the model query'));
      const payload = response.response;
      const models = normalizeClaudeModels(payload?.models);
      if (!models.length) return finish(new Error('Claude CLI returned an empty model list'));
      finish(null, { models, version: String(payload.claude_code_version || ''), at: Date.now() });
    });
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'ao-models', request: { subtype: 'initialize', hooks: null } }) + '\n');
  });
}
