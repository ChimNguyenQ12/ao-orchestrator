// Values on this symbol cannot be supplied by JSON, MCP arguments or a chat message.
export const INTERNAL_APPROVAL = Symbol('orchestrator-approved');
const secrets = new Set();
export function registerSecret(value) { if (value) secrets.add(String(value)); }
export function scrubSecrets(value) {
  let text = String(value ?? '');
  for (const secret of secrets) text = text.split(secret).join('[redacted]');
  return text.replace(/\b\d{5,16}:[A-Za-z0-9_-]{25,}\b/g, '[redacted]');
}
export function workerEnvironment(extra = {}) {
  const env = { ...process.env, ...extra };
  if (process.platform === 'win32') {
    env.PYTHONIOENCODING ??= 'utf-8';
    env.PYTHONUTF8 ??= '1';
  }
  for (const name of Object.keys(env)) {
    if (/^(CLAUDECODE$|CLAUDE_PID$|CLAUDE_CODE_|CLAUDE_AGENT_SDK_|AO_TELEGRAM_|TELEGRAM_|BOT_TOKEN$|VAULT_TOKEN$|AO_SYNC_MASTER_KEY$|AO_SYNC_PASSWORD$)/i.test(name)) delete env[name];
  }
  return env;
}
