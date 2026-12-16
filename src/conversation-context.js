// Native CLI history and the UI transcript are independent. Never use --last:
// multiple tasks may share the same working directory.
export function contextSettings(input = {}) {
  const contextMode = input.contextMode ?? 'resume';
  const historyTurns = Number(input.historyTurns ?? 12);
  if (!['resume', 'recent'].includes(contextMode)) throw new Error('Context mode must be resume or recent');
  if (!Number.isInteger(historyTurns) || historyTurns < 1 || historyTurns > 100) throw new Error('History turns must be an integer from 1 to 100');
  return { contextMode, historyTurns };
}

export const sessionId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id) ? id : '';

export function sessionFromEvent(adapter, event) {
  if (adapter === 'codex' && event.type === 'thread.started') return sessionId(event.thread_id);
  if (adapter === 'claude' && ['system', 'result'].includes(event.type)) return sessionId(event.session_id);
  if (adapter === 'gemini' && event.type === 'init') return sessionId(event.session_id);
  return '';
}

export function nativeResume({ agent, previous, host, workdir, contextMode }) {
  if (contextMode !== 'resume' || !previous || previous.status === 'running') return '';
  const saved = previous.nativeSession;
  if (!agent.sessionAdapter || !saved || saved.adapter !== agent.sessionAdapter || previous.agent !== agent.id || saved.host !== host || saved.workdir !== workdir || previous.request?.contextMode === 'recent') return '';
  return sessionId(saved.id);
}

export function historyText(turns, recent = false) {
  const clip = (s) => recent && s.length > 4000 ? s.slice(0, 4000) + '\n[Truncated for token savings]' : s;
  return turns.map((p, i) => `### Turn ${i + 1} — handled by ${p.meta.agentName} (run ${p.meta.id})\n**Request:** ${clip((p.meta.role === 'lead' ? p.meta.goal : p.meta.request?.goal) || p.meta.goal || '')}\n\n**Your earlier result:**\n${clip(p.output || '(no output recorded)')}`).join('\n\n');
}

export function resumeCommand(command, adapter, id) {
  if (!id) return command;
  if (adapter === 'codex') {
    // Keep sandbox, model, reasoning and directory flags on the exec parent.
    // The preset's final '-' is the stdin prompt, moved after the subcommand.
    if (!/\s-(?=\s|$)/.test(command)) throw new Error('Codex resume needs an exec command with a stdin prompt');
    return command.replace(/\s-(?=\s|$)/, '') + ` resume ${id} -`;
  }
  return command + ` --resume ${id}`;
}
