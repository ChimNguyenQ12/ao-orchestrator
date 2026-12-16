/* Setup › Terminal colors: templates, terminal and keyword colours, with a live sample terminal.
   The colour model lives in ssh-workspace.js (window.SSHHighlight), loaded on demand with xterm before render().
   Runs after the main page script and shares its globals ($, esc). */
(() => {
  if (!$('tcRules')) return;
  const RULES = {
    error: ['Errors', 'failed, fatal, denied, refused, not found'],
    warning: ['Warnings', 'warn, deprecated, timeout, retrying'],
    ok: ['Success', 'OK, success, connected, active (running)'],
    level: ['Log levels', 'DEBUG, INFO, NOTICE'],
    string: ['Quoted text', `'value', "value"`],
    url: ['Links', 'https://example.com/health'],
    ip: ['IP addresses', '192.0.2.11:22, 192.168.0.0/24'],
    time: ['Dates and times', '2026-11-30 10:01:02, 09:12:44'],
    keyword: ['SQL / CQL keywords', 'SELECT, FROM, WHERE, COMMIT'],
  };
  const THEME = { background: ['Background', 'behind the text'], foreground: ['Text', 'normal output'], cursor: ['Cursor', '█ where you type'] };
  const E = '\x1b[0m', G = '\x1b[1;32m', B = '\x1b[1;34m';
  // Realistic output: a shell, a service, a log, SQL and a program that colours its own output.
  const SAMPLE = [
    `${G}ops@web01${E}:${B}~${E}$ systemctl status nginx`,
    `${G}●${E} nginx.service - web server`,
    `   Active: active (running) since 2026-11-30 09:12:44`,
    `${G}ops@web01${E}:${B}~${E}$ tail -4 server.log`,
    `10:01:02 INFO  Connected to 192.0.2.11:9042`,
    `10:01:05 WARN  Request timed out, retrying`,
    `10:01:06 ERROR Connection refused: https://api.local/health`,
    `10:01:07 DEBUG Health check OK (deprecated API)`,
    `${G}ops@web01${E}:${B}~${E}$ psql -U app slotty`,
    `slotty=# SELECT id FROM "Game" WHERE "PersonID" = -1;`,
    `slotty=# DELETE FROM audit WHERE day < '2026-01-01';`,
    `ERROR:  permission denied for table audit`,
    `slotty=# COMMIT;`,
    `${G}ops@web01${E}:${B}~${E}$ ls --color   ${'\x1b[2m'}# its own colours stay${E}`,
    `${B}backups${E}  ${G}deploy.sh${E}  ${'\x1b[31m'}error.log${E}  notes.txt`,
    `${G}ops@web01${E}:${B}~${E}$ `,
  ].join('\r\n');
  let term = null, fit = null, highlight = null;
  const H = () => window.SSHHighlight;
  const current = () => { const c = H().settings(); return { template: c.template, colors: { ...c.colors }, theme: { ...c.theme }, off: [...c.off] }; };
  const save = (next) => H().save(next);
  const hex6 = (c) => String(c || '#000000').slice(0, 7);

  function preview() {
    const box = $('tcSample'); if (!box || !window.Terminal) return;
    const theme = H().theme(); box.style.background = theme.background;
    if (!term) {
      term = new Terminal({ theme, fontFamily: 'Consolas, "Cascadia Code", "SF Mono", monospace', fontSize: 15, lineHeight: 1.2, cursorBlink: false, disableStdin: true, scrollback: 0, rows: 16, allowProposedApi: true });
      if (window.FitAddon) { fit = new FitAddon.FitAddon(); term.loadAddon(fit); }
      term.open(box); const Highlighter = H().TerminalHighlighter; highlight = new Highlighter(term);
      try { fit?.fit(); } catch {}
      term.write(SAMPLE);
      window.addEventListener('resize', () => { if (box.offsetParent) try { fit?.fit(); } catch {} });
    } else { term.options.theme = theme; try { fit?.fit(); } catch {} }
    if (H().on()) highlight.refresh(); else highlight.clear();
    $('tcPreviewNote').textContent = H().on() ? 'keywords coloured' : 'keyword colours off';
  }

  function swatch(t) {
    const th = { ...H().baseTheme, ...t.theme }, c = (n) => t.colors[n] || H().rules.find((r) => r.name === n).color;
    return `<span class="tc-swatch" style="background:${th.background};color:${th.foreground}"><span style="color:${c('time')}">10:01</span> <span style="color:${c('error')}">ERROR</span> <span style="color:${c('ok')}">OK</span><br><span style="color:${c('keyword')}">SELECT</span> <span style="color:${c('string')}">'x'</span> <span style="color:${c('ip')}">10.0.0.1</span></span>`;
  }

  function row(id, [label, hint], color, { toggle, on = true, changed } = {}) {
    return `<div class="tc-row${toggle ? '' : ' no-toggle'}${on ? '' : ' off'}" data-tc-row="${id}">
      ${toggle ? `<input type="checkbox" data-tc-toggle="${id}" ${on ? 'checked' : ''} aria-label="Colour ${esc(label)}">` : ''}
      <div class="tc-name"><b>${esc(label)}</b><span class="tc-chip">${esc(hint)}</span></div>
      <div class="tc-pick">${changed ? `<button type="button" class="link" data-tc-default="${id}" title="Use the template's colour">Default</button>` : ''}<code>${esc(hex6(color))}</code><input type="color" data-tc-color="${id}" value="${esc(hex6(color))}" aria-label="${esc(label)} colour"></div>
    </div>`;
  }

  // Each hint is shown in its colour on the terminal background (the background row: text on that background).
  function paintChips() {
    const t = H().theme();
    for (const chip of document.querySelectorAll('#v-termcolors .tc-chip')) {
      const [kind, name] = chip.closest('[data-tc-row]').dataset.tcRow.split('.');
      chip.style.background = t.background;
      chip.style.color = kind === 'rule' ? H().ruleColor(name) : name === 'background' ? t.foreground : t[name];
    }
  }
  function render() {
    if (!H()) return;
    const c = H().settings(), edited = Object.keys(c.colors).length + Object.keys(c.theme).length > 0, theme = H().theme();
    $('tcTemplates').innerHTML = H().templates.map((t) => `<button type="button" class="tc-template" role="radio" aria-checked="${t.id === c.template}" data-tc-template="${t.id}">
      <b>${esc(t.label)}${t.id === c.template && edited ? '<small>· edited</small>' : ''}</b>${swatch(t)}</button>`).join('');
    $('tcTheme').innerHTML = Object.entries(THEME).map(([k, text]) => row('theme.' + k, text, theme[k], { changed: k in c.theme })).join('');
    $('tcOn').checked = H().on();
    $('tcRules').innerHTML = H().rules.map((r) => row('rule.' + r.name, RULES[r.name] || [r.name, ''], H().ruleColor(r.name),
      { toggle: true, on: !c.off.includes(r.name), changed: r.name in c.colors })).join('');
    paintChips(); preview();
  }
  window.renderTerminalColors = render;

  function setColor(id, value) {
    const next = current(), [kind, name] = id.split('.');
    (kind === 'theme' ? next.theme : next.colors)[name] = value; save(next);
  }
  $('tcTemplates').onclick = (e) => {
    const b = e.target.closest('[data-tc-template]'); if (!b) return;
    const c = current();
    // A template brings its whole palette: earlier colour changes are replaced; switched-off groups stay off.
    save({ template: b.dataset.tcTemplate, colors: {}, theme: {}, off: c.off }); render();
  };
  for (const box of ['tcTheme', 'tcRules']) {
    // Dragging in the colour picker updates the preview live; the list is redrawn when the picker closes.
    $(box).addEventListener('input', (e) => {
      const input = e.target.closest('[data-tc-color]'); if (!input) return;
      setColor(input.dataset.tcColor, input.value);
      input.closest('.tc-row').querySelector('code').textContent = input.value;
      paintChips(); preview();
    });
    $(box).addEventListener('change', (e) => {
      const toggle = e.target.closest('[data-tc-toggle]');
      if (toggle) {
        const next = current(), name = toggle.dataset.tcToggle.split('.')[1];
        next.off = toggle.checked ? next.off.filter((x) => x !== name) : [...new Set([...next.off, name])]; save(next);
      }
      render();
    });
    $(box).addEventListener('click', (e) => {
      const def = e.target.closest('[data-tc-default]'); if (!def) return;
      const next = current(), [kind, name] = def.dataset.tcDefault.split('.');
      delete (kind === 'theme' ? next.theme : next.colors)[name]; save(next); render();
    });
  }
  $('tcOn').onchange = () => { H()?.setOn($('tcOn').checked); render(); };
  $('tcReset').onclick = () => { if (!H()) return; save(null); H().setOn(true); render(); };
  // Another browser tab changed the colours: show the same here.
  window.addEventListener('storage', (e) => { if ((e.key === 'ao.ssh.colors' || e.key === 'ao.ssh.highlight') && $('v-termcolors').classList.contains('on')) render(); });
})();
