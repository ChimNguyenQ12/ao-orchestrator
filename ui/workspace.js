// Small, dependency-free renderers. All model/user content is escaped before becoming HTML.
(function () {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Display-only recovery of valid UTF-8 byte sequences misread as Windows-1252
  // or Latin-1. Correct Unicode, invalid sequences and replacement characters
  // remain untouched. The stored command output is never modified.
  const legacyBytes = new Map();
  const windows1252 = new TextDecoder('windows-1252');
  for (let byte = 0; byte < 256; byte++) {
    legacyBytes.set(windows1252.decode(Uint8Array.of(byte)), byte);
    if (!legacyBytes.has(String.fromCharCode(byte))) legacyBytes.set(String.fromCharCode(byte), byte);
  }
  const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
  function readableOutput(raw) {
    const original = String(raw ?? '');
    let text = original;
    for (let pass = 0; pass < 3; pass++) {
      const chars = Array.from(text), result = [];
      let changed = false;
      for (let i = 0; i < chars.length; i++) {
        const lead = legacyBytes.get(chars[i]);
        const size = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
        const bytes = size ? chars.slice(i, i + size).map(c => legacyBytes.get(c)) : [];
        if (size && bytes.length === size && bytes.slice(1).every(b => b >= 0x80 && b <= 0xbf)) {
          try {
            result.push(strictUtf8.decode(Uint8Array.from(bytes)));
            i += size - 1; changed = true; continue;
          } catch { /* The sequence is not valid UTF-8: keep the original. */ }
        }
        result.push(chars[i]);
      }
      if (!changed) break;
      text = result.join('');
    }
    return { text, repaired: text !== original };
  }
  // Kept in step with MEDIA_TYPES in src/local-files.js (no SVG).
  const MEDIA_EXT = 'png|jpe?g|gif|webp|bmp|avif|mp4|m4v|webm|mov|ogv|mkv|mp3|wav|m4a|ogg|flac|aac';
  const MEDIA_RE = new RegExp(`\\.(${MEDIA_EXT})$`, 'i');
  // → { kind: 'image'|'video'|'audio', name } for a link or path to a media file, else null.
  function mediaOf(raw) {
    const s = String(raw || '').trim().replace(/[?#].*$/, '');
    const m = MEDIA_RE.exec(s);
    if (!m) return null;
    const ext = m[1].toLowerCase();
    const kind = /^(mp3|wav|m4a|ogg|flac|aac)$/.test(ext) ? 'audio' : /^(mp4|m4v|webm|mov|ogv|mkv)$/.test(ext) ? 'video' : 'image';
    return { kind, name: s.split(/[\\/]/).pop() };
  }
  // Disclosure wrappers from model answers are presentation markup, not prose.
  // Remove only these tags; other HTML still goes through normal escaping.
  function stripDisclosureTags(raw) {
    return String(raw).replace(/\\?(?:<\/?(?:details|summary)(?=[\s/>])[^<>]*>|&lt;\/?(?:details|summary)(?=[\s/&])(?:(?!&gt;)[^\r\n])*&gt;)/gi, ' ');
  }
  function inline(raw) {
    const tokens = [];
    const hold = (html) => `\uE000${tokens.push(html) - 1}\uE001`;
    let text = String(raw).replace(/`([^`]+)`/g, (_, code) => hold(`<code>${esc(code)}</code>`));
    text = stripDisclosureTags(text);
    text = text.replace(/\[([^\]]+)\]\(([^\s)]+)\)/g, (_, label, url) => /^(https?:\/\/|mailto:|#)/i.test(url) ? hold(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`) : hold(`${esc(label)} <code>${esc(url)}</code>`));
    // Bare media links and file paths (images, videos, audio) become clickable for the in-app viewer.
    text = text.replace(new RegExp(`\\bhttps?:\\/\\/[^\\s<>"'\`)\\]]+?\\.(?:${MEDIA_EXT})(?:\\?[^\\s<>"'\`)\\]]*)?(?=$|[\\s)\\],.;:!?])`, 'gi'), (url) => hold(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`));
    text = text.replace(new RegExp(`(^|[\\s(])((?:[A-Za-z]:[\\\\/]|~?[\\\\/]|\\.{1,2}[\\\\/])?[\\w.\\-\\\\/]*[\\w-]\\.(?:${MEDIA_EXT}))(?=$|[\\s),.;:!?])`, 'gim'), (_, pre, p) => pre + hold(`<code>${esc(p)}</code>`));
    text = esc(text).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    return text.replace(/\uE000(\d+)\uE001/g, (_, n) => tokens[Number(n)] || '');
  }
  function markdown(raw) {
    const lines = String(raw || '').replace(/\r/g, '').split('\n'), out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      if (!stripDisclosureTags(line).trim()) { i++; continue; }
      if (/^\s*```/.test(line)) {
        const code = []; i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
        i++; out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`); continue;
      }
      const heading = /^(#{1,6})\s+(.+)/.exec(line);
      if (heading) { const level = Math.min(4, heading[1].length + 1); out.push(`<h${level}>${inline(heading[2])}</h${level}>`); i++; continue; }
      if (/^\s*([-*_])\1\1+\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
      if (line.includes('|') && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] || '')) {
        const cells = (s) => s.trim().replace(/^\||\|$/g, '').split('|').map((x) => inline(x.trim()));
        const head = cells(line); i += 2; const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
        out.push(`<div class="md-table"><table><thead><tr>${head.map((x) => `<th>${x}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((x) => `<td>${x}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`); continue;
      }
      const list = /^\s*(?:([-+*])|\d+[.)])\s+(.+)/.exec(line);
      if (list) {
        const tag = list[1] ? 'ul' : 'ol', items = [];
        while (i < lines.length) { const m = /^\s*(?:([-+*])|\d+[.)])\s+(.+)/.exec(lines[i]); if (!m || (m[1] ? 'ul' : 'ol') !== tag) break; items.push(`<li>${inline(m[2])}</li>`); i++; }
        out.push(`<${tag}>${items.join('')}</${tag}>`); continue;
      }
      if (/^>\s?/.test(line)) { out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`); i++; continue; }
      const para = [line]; i++;
      while (i < lines.length && stripDisclosureTags(lines[i]).trim() && !/^(#{1,6}\s|\s*```|\s*[-+*]\s|\s*\d+[.)]\s|>)/.test(lines[i])) para.push(lines[i++]);
      out.push(`<p>${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`);
    }
    return out.join('');
  }
  const labels = { running: 'Running', pending: 'Pending', done: 'Done', failed: 'Error', cancelled: 'Stopped', skipped: 'Blocked', lost: 'Interrupted' };
  const color = (status) => status === 'running' ? '#3b82f6' : status === 'done' ? '#22a06b' : ['failed', 'lost'].includes(status) ? '#dc5252' : '#88909c';
  // opts.lead: { plan: {start, end}, synth: {start, end} }; opts.elapsed(start, end) → "running 3m 2s" | "took 1m 5s".
  // opts.retry(step) → tooltip text when the step can run again (adds a ↻ badge), or '' when it cannot.
  function graph(t, opts = {}) {
    const steps = t.steps || [], placed = new Set(), lanes = [];
    const timer = (start, end) => !start || !opts.elapsed ? '' : `data-elapsed-start="${esc(start)}"${end ? ` data-elapsed-end="${esc(end)}"` : ''}`;
    while (placed.size < steps.length) {
      const ready = steps.filter((s) => !placed.has(s.id) && (s.dependsOn || []).every((d) => placed.has(d)));
      const lane = ready.length ? ready : steps.filter((s) => !placed.has(s.id));
      lanes.push(lane); lane.forEach((s) => placed.add(s.id));
    }
    // Cards never touch: each row is laid out from the real card width plus a gap, centred; up to 3 per row.
    const W = 300, HW = W / 2, GAP = 28, PER = 3;
    const widest = Math.min(PER, Math.max(1, ...lanes.map((l) => l.length)));
    const width = Math.max(640, widest * W + (widest - 1) * GAP + 48);
    const slot = (i, n) => { const k = Math.min(PER, n - Math.floor(i / PER) * PER), row = k * W + (k - 1) * GAP; return width / 2 - row / 2 + HW + (i % PER) * (W + GAP); };
    const nodes = [{ id: 'lead-plan', x: width / 2, y: 54, title: 'Lead · planning', actor: t.lead?.agentName || '', status: t.status === 'planning' ? 'running' : steps.length ? 'done' : 'pending', runId: t.planRun, startedAt: opts.lead?.plan?.start, endedAt: opts.lead?.plan?.end }];
    let y = 166;
    for (const lane of lanes) {
      lane.forEach((s, i) => nodes.push({ ...s, step: true, wait: opts.wait?.(s) || null, x: slot(i, lane.length), y: y + Math.floor(i / PER) * 110, title: `${s.id} · ${s.title}`, actor: `W${s.worker + 1} · ${t.workers?.[s.worker]?.agentName || ''}`, runId: s.runId }));
      y += Math.ceil(lane.length / PER) * 110;
    }
    nodes.push({ id: 'lead-final', x: width / 2, y, title: 'Lead · synthesis', actor: t.lead?.agentName || '', status: t.status === 'synthesizing' ? 'running' : t.finalRun ? 'done' : 'pending', runId: t.finalRun, startedAt: opts.lead?.synth?.start, endedAt: opts.lead?.synth?.end });
    const byId = new Map(nodes.map((n) => [n.id, n])), edges = [];
    for (const s of steps) for (const dep of s.dependsOn?.length ? s.dependsOn : ['lead-plan']) edges.push([byId.get(dep), byId.get(s.id)]);
    const depended = new Set(steps.flatMap((s) => s.dependsOn || []));
    for (const s of steps.filter((s) => !depended.has(s.id))) edges.push([byId.get(s.id), byId.get('lead-final')]);
    if (!steps.length) edges.push([nodes[0], nodes.at(-1)]);
    return `<svg class="team-graph" viewBox="0 0 ${width} ${y + 55}" role="group" aria-label="Lead, worker, and synthesis handoff graph"><defs><marker id="graph-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="currentColor"/></marker></defs>${t.outOfDate ? '<text class="graph-outdated" x="12" y="12">Out of date - retry this turn recommended</text>' : ''}${edges.filter(([a,b])=>a&&b).map(([a,b]) => `<path class="graph-edge ${b.status === 'running' ? 'live' : ''}" d="M${a.x},${a.y+37} C${a.x},${a.y+60} ${b.x},${b.y-60} ${b.x},${b.y-39}" fill="none" stroke="${color(b.status)}" marker-end="url(#graph-arrow)"/>`).join('')}${nodes.map((n) => `<g class="graph-node" ${n.runId ? `data-goto="${esc(n.runId)}" role="button" tabindex="0"` : n.step ? `data-step-info="${esc(n.id)}" role="button" tabindex="0"` : ''}><title>${esc(n.title)} · ${esc(n.actor)}</title><rect x="${n.x-HW}" y="${n.y-37}" width="${W}" height="74" rx="9"/><circle cx="${n.x-HW+14}" cy="${n.y-21}" r="3" fill="${color(n.status)}"/><text x="${n.x-HW+23}" y="${n.y-17}" class="graph-status">${esc(n.reused ? 'Reuse completed results' : labels[n.status] || n.status)}</text>${!n.reused && timer(n.startedAt, n.endedAt) ? `<text x="${n.x+HW-10}" y="${n.y-17}" text-anchor="end" class="graph-status graph-elapsed" ${timer(n.startedAt, n.endedAt)}>${esc(opts.elapsed(n.startedAt, n.endedAt))}</text>` : ''}${n.wait ? `<text x="${n.x+HW-10}" y="${n.y-17}" text-anchor="end" class="graph-status graph-wait"><title>${esc(n.wait.long)}</title>⏳ ${esc(n.wait.short)}</text>` : ''}<text x="${n.x-HW+13}" y="${n.y+2}" class="graph-title">${esc(n.title.length > 31 ? n.title.slice(0, 30) + '…' : n.title)}</text><text x="${n.x-HW+13}" y="${n.y+20}" class="graph-actor">${esc(n.actor.slice(0,36))}</text>${n.step && opts.stop?.(n) ? `<g class="graph-stop" data-stop-step="${esc(n.id)}" role="button" tabindex="0" aria-label="Stop ${esc(n.id)}"><title>Stop this worker; independent steps continue</title><circle cx="${n.x+HW-18}" cy="${n.y+37}" r="11"/><text x="${n.x+HW-18}" y="${n.y+41.5}" text-anchor="middle">&#9632;</text></g>` : ''}${n.step && opts.retry?.(n) ? `<g class="graph-retry" data-retry-step="${esc(n.id)}" role="button" tabindex="0" aria-label="Retry ${esc(n.id)}"><title>${esc(opts.retry(n))}</title><circle cx="${n.x+HW-18}" cy="${n.y+37}" r="11"/><text x="${n.x+HW-18}" y="${n.y+41.5}" text-anchor="middle">↻</text></g>` : ''}</g>`).join('')}</svg>`;
  }
  // Recheck scope before saving a download. An already-running older server
  // may ignore the new task query until it can be restarted without stopping work.
  function taskSession(bundle, key) {
    if (!/^(run|team):[A-Za-z0-9_-]{1,120}$/.test(key) || bundle?.format !== 'agent-orchestrator-session' || !Array.isArray(bundle.runs)) throw new Error('Select a valid task session to export.');
    const [kind, id] = key.split(':'), allTeams = bundle.teams || [], allRuns = bundle.runs.filter(r => r.meta?.role !== 'scribe');
    const teamMap = new Map(allTeams.map(t => [t.id, t]));
    const selectedRun = kind === 'run' && (allRuns.find(r => r.meta.id === id) || allRuns.find(r => !r.meta.team && r.meta.thread === id));
    const selectedTeam = kind === 'team' ? allTeams.find(t => t.id === id || (t.thread || t.id) === id) : selectedRun?.meta.team && teamMap.get(selectedRun.meta.team);
    const teamRoot = selectedTeam ? selectedTeam.thread || selectedTeam.id : selectedRun?.meta.team;
    const root = teamRoot || (selectedRun && (selectedRun.meta.thread || selectedRun.meta.id));
    if (!root) throw new Error('Task not found for session export.');
    const scopeKey = (teamRoot ? 'team:' : 'run:') + root;
    const teams = teamRoot ? allTeams.filter(t => (t.thread || t.id) === root) : [];
    const runs = allRuns.filter(({ meta: m }) => teamRoot ? m.team && (teamMap.get(m.team)?.thread || m.team) === root : !m.team && (m.thread || m.id) === root);
    if (!runs.length) throw new Error('Task not found for session export.');
    const ids = new Set(runs.map(r => r.meta.id)), record = bundle.tasks?.[scopeKey];
    const title = bundle.scope?.key === scopeKey ? bundle.scope.title : selectedTeam?.title || selectedTeam?.goal || runs[0].meta.conversationTitle || runs[0].meta.goal;
    const stepChats = {};
    for (const t of teams) {
      const chats = (bundle.stepChats?.[t.id] || []).filter(c => ids.has(c.runId));
      const known = new Set(chats.map(c => c.runId));
      for (const { meta: m } of runs) if (m.team === t.id && m.stepChat && !known.has(m.id)) chats.push({ stepId: m.teamStepId, runId: m.id,
        question: m.request?.goal || m.goal, at: m.startedAt, from: m.from || '', act: ['write', 'full'].includes(m.policy?.ranAs) });
      if (chats.length) stepChats[t.id] = chats;
    }
    return { format: bundle.format, version: bundle.version, project: bundle.project, exportedAt: bundle.exportedAt, host: bundle.host,
      scope: { kind: 'task', key: scopeKey, title }, record: { summary: null, covered: [], updatedAt: '', by: null },
      tasks: record ? { [scopeKey]: { ...record, covered: (record.covered || []).filter(id => ids.has(id)) } } : {},
      markdown: bundle.scope?.key === scopeKey ? bundle.markdown : `# Session record — ${title}\n\n${scopeKey}\n`,
      runs, teams, stepChats, context: bundle.context || {} };
  }
  globalThis.AOWorkspace = { markdown, graph, mediaOf, readableOutput, taskSession };
})();
