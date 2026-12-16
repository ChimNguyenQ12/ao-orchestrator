// The task timeline: one short line per step (a message, a tool call, an edit), with the full content kept apart in
// `more` for the UI to show inside a collapsed <details>. A tool's result is merged into its own step, so there are
// no separate "tool returned a result" rows. Raw reasoning and prompt text stay out.
// Bounded so a page refresh stays light: the raw log (Log tab) keeps everything.
const TEXT_MAX = 6000, SIDE_MAX = 4000, OUTPUT_MAX = 3000, LINE_MAX = 160;
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s; };
const firstLine = (s, n = 300) => { const t = String(s ?? '').trim(); const l = t.split(/\r?\n/)[0]; return l.length > n ? l.slice(0, n) + '…' : l + (t.includes('\n') ? ' …' : ''); };
const toolDetail = (input) => input?.command || input?.file_path || input?.notebook_path || input?.path || input?.dir_path || input?.pattern || input?.query || input?.url || input?.description || '';
const planDetail = (steps = []) => steps.map(s => `${s.completed || s.status === 'completed' ? '✓' : s.status === 'inProgress' ? '→' : '·'} ${s.step || s.text || ''}`).join('\n');
const textOf = (content) => typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => (typeof c === 'string' ? c : c?.text || '')).filter(Boolean).join('\n') : '';
const SHELL = new Set(['Bash', 'PowerShell', 'shell', 'run_shell_command', 'exec_command']);
const EDIT = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'replace', 'write_file']);

// Title, one-line detail and the expandable content for a tool call (Claude and Gemini use the same idea).
function describeTool(name, input = {}) {
  const file = input.file_path || input.notebook_path || input.path || input.absolute_path || '';
  if (name === 'Edit' || name === 'replace') return { kind: 'file', title: 'Edit', detail: file, more: { edits: [{ file, before: clip(input.old_string, SIDE_MAX), after: clip(input.new_string, SIDE_MAX) }] } };
  if (name === 'MultiEdit') return { kind: 'file', title: 'Edit', detail: file, more: { edits: (input.edits || []).slice(0, 20).map((e) => ({ file, before: clip(e.old_string, SIDE_MAX), after: clip(e.new_string, SIDE_MAX) })) } };
  if (name === 'Write' || name === 'write_file') return { kind: 'file', title: 'Write', detail: file, more: { file, content: clip(input.content, SIDE_MAX) } };
  if (name === 'NotebookEdit') return { kind: 'file', title: 'Edit notebook', detail: file, more: { file, content: clip(input.new_source, SIDE_MAX) } };
  if (SHELL.has(name)) return { kind: 'tool', title: name === 'PowerShell' ? 'PowerShell' : 'Run command', detail: firstLine(input.command), more: { command: clip(input.command, SIDE_MAX) } };
  if (name === 'Read') {
    const range = input.offset ? ` (lines ${input.offset}–${input.limit ? input.offset + input.limit - 1 : 'end'})` : '';
    return { kind: 'tool', title: 'Read', detail: file + range };
  }
  if (name === 'Grep') return { kind: 'tool', title: 'Search', detail: `${input.pattern || ''}${input.path ? ' · ' + input.path : ''}${input.glob ? ' · ' + input.glob : ''}` };
  if (name === 'Glob') return { kind: 'tool', title: 'Find files', detail: `${input.pattern || ''}${input.path ? ' · ' + input.path : ''}` };
  if (name === 'TodoWrite') return { kind: 'plan', title: 'Plan updated', detail: (input.todos || []).map((t) => `${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '→' : '·'} ${t.content || ''}`).join('\n') };
  return { kind: 'tool', title: name || 'Use tool', detail: firstLine(toolDetail(input)) };
}

export function parseActivity(raw, limit = 50) {
  const events = [];
  const summaries = new Map(), byId = new Map();
  const add = (kind, title, detail = '', at, more) => {
    const entry = { kind, title: String(title).slice(0, LINE_MAX), detail: String(detail).slice(0, 1000) };
    if (at) entry.at = at;
    if (more) entry.more = more;
    events.push(entry);
    return entry;
  };
  // A message: its first part on the line, the whole text in the details when it is longer.
  const message = (text, at) => {
    const t = String(text).trim();
    return add('progress', 'Assistant message', t.length > 600 ? t.slice(0, 600) + '…' : t, at, t.length > 600 ? { text: clip(t, TEXT_MAX) } : undefined);
  };
  // A tool's result joins its call: shell output is kept (collapsed); for reads and searches only errors are.
  const result = (entry, output, isError, exitCode) => {
    if (!entry) return;
    if (isError) entry.kind = 'error';
    const keep = isError || entry.more?.command !== undefined;
    if (keep && String(output || '').trim()) entry.more = { ...(entry.more || {}), output: clip(output, OUTPUT_MAX) };
    if (exitCode !== undefined && exitCode !== null) entry.more = { ...(entry.more || {}), exitCode };
  };
  const lines = String(raw || '').split(/\r?\n/);
  let section = '', streamedMessage = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line === 'user') { section = 'user'; continue; }
    if (['thinking', 'codex', 'assistant'].includes(line)) { section = line; continue; }
    if (section === 'user') continue;
    if (line.startsWith('{')) {
      try {
        const e = JSON.parse(line);
        const at = e.at || e.timestamp;
        // Gemini streams consecutive chunks of one visible assistant message.
        if (e.type === 'message' && e.role === 'assistant' && typeof e.content === 'string') {
          if (e.delta && streamedMessage) streamedMessage.detail = (streamedMessage.detail + e.content).slice(0, 1000);
          else streamedMessage = add('progress', 'Assistant message', e.content, at);
          continue;
        }
        streamedMessage = null;
        if (e.type === 'tool_use') { const d = describeTool(e.tool_name, e.parameters); const x = add(d.kind, d.title, d.detail, at, d.more); if (e.tool_id) byId.set('g:' + e.tool_id, x); }
        if (e.type === 'tool_result') result(byId.get('g:' + e.tool_id), e.output || e.error?.message, e.status === 'error');
        // Claude stream-json.
        for (const b of e.type === 'assistant' ? e.message?.content || [] : []) {
          if (b.type === 'tool_use') { const d = describeTool(b.name, b.input); const x = add(d.kind, d.title, d.detail, at, d.more); if (b.id) byId.set(b.id, x); }
          if (b.type === 'text' && b.text?.trim()) message(b.text, at);
        }
        if (e.type === 'user') for (const b of e.message?.content || []) {
          if (b.type === 'tool_result') { const out = textOf(b.content); const code = /Exit code (\d+)/i.exec(out)?.[1]; result(byId.get(b.tool_use_id), out, b.is_error, code === undefined ? undefined : +code); }
        }
        // Codex JSON events, including custom CLI configurations.
        const item = e.item;
        if (e.type === 'reasoning.summary.delta' && typeof e.delta === 'string' && e.itemId) {
          let summary = summaries.get(e.itemId);
          if (!summary) { summary = { parts: [], entry: add('summary', 'Reasoning summary', '', at) }; summaries.set(e.itemId, summary); }
          const part = Number.isInteger(e.part) && e.part >= 0 && e.part < 100 ? e.part : 0;
          summary.parts[part] = ((summary.parts[part] || '') + e.delta).slice(0, 1000);
          summary.entry.detail = summary.parts.filter(Boolean).join('\n').slice(0, 1000);
        }
        if (e.type === 'item.completed' && item?.type === 'reasoning' && item.text?.trim()) {
          const streamed = summaries.get(item.id);
          if (streamed) streamed.entry.detail = item.text.slice(0, 1000);
          else add('summary', 'Reasoning summary', item.text, at);
        }
        if (e.type === 'item.completed' && item?.type === 'agent_message' && item.text?.trim()) message(item.text, at);
        if (item?.type === 'todo_list' && item.items?.length) add('plan', 'Plan updated', planDetail(item.items), at);
        if (e.type === 'turn.plan.updated' && e.plan?.length) add('plan', 'Plan updated', planDetail(e.plan), at);
        if (item?.type === 'command_execution' && ['item.started', 'item.completed'].includes(e.type)) {
          // One row per command: started creates it, completed adds the exit code and output.
          let x = item.id && byId.get('c:' + item.id);
          if (!x) { x = add('tool', 'Run command', firstLine(item.command), at, { command: clip(item.command, SIDE_MAX) }); if (item.id) byId.set('c:' + item.id, x); }
          if (e.type === 'item.completed') result(x, item.aggregated_output, !!item.exit_code || item.status === 'declined', item.exit_code ?? undefined);
        }
        if (item?.type === 'file_change' && e.type === 'item.completed') {
          const changes = item.changes || [];
          const diffs = changes.filter((c) => c.diff || c.unified_diff).map((c) => ({ file: c.path, diff: clip(c.diff || c.unified_diff, SIDE_MAX) }));
          add('file', 'Update file', changes.map((c) => c.path).join(', '), at, diffs.length ? { diffs } : undefined);
        }
        if (item?.type === 'mcp_tool_call') add('tool', `${item.server || 'MCP'} · ${item.tool || 'tool'}`, '', at);
        if (item?.type === 'web_search' && e.type === 'item.completed') add('tool', 'Web search', item.query, at);
        if (e.type === 'approval.pending') add('tool', 'Waiting for command approval', e.command, at);
        // Only a failed end is news; a normal end is shown by the answer itself.
        if ((e.type === 'result' && e.is_error) || e.type === 'turn.failed' || (e.type === 'turn.completed' && e.status === 'error')) add('error', 'Agent reported an error', '', at);
        continue;
      } catch { /* Not a complete JSON event: try the text format below. */ }
    }
    // Codex's default human-readable stream. Ignore user/analysis blocks.
    if (line === 'exec') { section = 'exec'; add('tool', 'Run command', lines[i + 1]?.trim()); }
    else if (/^.+ exited \d+ in /i.test(line) || /^(succeeded|failed) in [\d.]+m?s/i.test(line)) add(/failed|exited [1-9]/i.test(line) ? 'error' : 'result', line);
    else if (line === 'file update:' || line === 'apply_patch' || line === 'Success. Updated the following files:') { section = 'file'; add('file', 'Update file', lines[i + 1]?.trim()); }
    else if (section === 'file' && /^[AMDU] [^\s]/.test(line)) add('file', line);
  }
  return events.slice(-limit);
}
