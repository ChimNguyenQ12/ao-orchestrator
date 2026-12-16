// Saved secrets are referenced by name in task text as {{secret:name}}; the value itself never enters a goal,
// handoff, log or session record. The agent fetches it only at the moment of use with `ao-secret <name>`.
export const SECRET_NAME = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const REF = /\{\{\s*secret:([a-z0-9][a-z0-9._-]{0,47})\s*\}\}/g;

/** Distinct secret names referenced in the given texts, in order of first appearance. */
export function secretRefs(...texts) {
  const out = new Set();
  for (const text of texts.flat()) for (const m of String(text || '').matchAll(REF)) out.add(m[1]);
  return [...out];
}

export const secretRef = (name) => `{{secret:${name}}}`;

// withUser: the names that also have a username saved, so `ao-secret <name> --user` works for them.
export function secretsHandoff(names, withUser = []) {
  if (!names?.length) return '';
  const users = new Set(withUser), sample = names.find((n) => users.has(n));
  return `## Saved secrets\n` +
    `The user stored these logins in the Orchestrator vault and referenced them in this task as {{secret:<name>}}. You do not see their values, and must not try to.\n` +
    names.map((n) => `- \`${n}\` (${secretRef(n)}) — ${users.has(n) ? 'username + password/token' : 'password/token only (no username saved)'}`).join('\n') + '\n\n' +
    `\`ao-secret <name>\` prints the password or token; \`ao-secret <name> --user\` prints the username, when one is saved. ` +
    `Use them only inside the command that logs in, by command substitution, as that app expects (basic auth, a login form, a token header…), so the values never appear in your messages, files or logs:\n` +
    '```\n' +
    (sample
      ? `# bash / sh\ncurl -u "$(ao-secret ${sample} --user):$(ao-secret ${sample})" https://example\n` +
        `# PowerShell\n$u = ao-secret ${sample} --user; $p = ao-secret ${sample}; curl.exe -u "\${u}:\${p}" https://example\n`
      : `# bash / sh\ncurl -H "Authorization: Bearer $(ao-secret ${names[0]})" https://example\n` +
        `# PowerShell\n$p = ao-secret ${names[0]}; curl.exe -H "Authorization: Bearer $p" https://example\n`) +
    '```\n' +
    `- Never print, echo, cat or write a password/token to a file, and never paste it into your answer. Outputs that contain it are redacted.\n` +
    `- \`ao-secret\` runs on this computer only. For a remote server, substitute it locally inside the ao-ssh/ssh command string.\n` +
    `- If \`ao-secret\` fails with "vault is locked", the user has sealed the vault: stop using secrets and report it. Do not ask for the value in another way.`;
}
