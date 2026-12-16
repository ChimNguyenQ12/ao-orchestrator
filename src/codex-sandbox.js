// Windows sandbox setup grants ACLs on every writable root before starting any
// command. Drive roots (notably C:\) cannot be provisioned by a normal user.
export const windowsDriveRoot = (value) => /^[a-z]:[\\/]+$/i.test(String(value || ''));

export function codexWorkspaceScope(agent, workspaces, { platform = process.platform, sandboxed = true } = {}) {
  const codex = agent.sessionAdapter === 'codex' || agent.id === 'codex' || agent.approvals === 'app-server';
  if (!codex || platform !== 'win32' || !sandboxed) return { workspaces, note: '' };
  const roots = workspaces.filter(w => w.write && windowsDriveRoot(w.path));
  if (!roots.length) return { workspaces, note: '' };
  return {
    workspaces: workspaces.map(w => roots.includes(w) ? { ...w, write: false } : w),
    note: 'Codex Windows sandbox: whole drives are read-only. Edits are allowed in the project and explicitly selected writable subfolders. Select a specific folder to edit files elsewhere; drive roots are not passed to sandbox setup.',
  };
}

// A CLI can exit zero after explaining that its tool could not even start.
// Inspect structured command results, never quoted errors in an assistant answer.
export function sandboxFailure(events) {
  let failure = '';
  for (const event of events) {
    const item = event?.item;
    if (event?.type !== 'item.completed' || item?.type !== 'command_execution') continue;
    if (item.exit_code === 0 && item.status !== 'failed' && item.status !== 'declined') { failure = ''; continue; }
    const output = String(item.aggregated_output || '');
    const match = output.match(/^(?:Failed to create unified exec process:|windows sandbox failed:)\s*[^\r\n]+|^permission path cannot be represented losslessly/im);
    if (match) failure = match[0].slice(0, 1500);
  }
  return failure;
}

export function sandboxFailureFromLog(raw) {
  return sandboxFailure(String(raw).split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }));
}
