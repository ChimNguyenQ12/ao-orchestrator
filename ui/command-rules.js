/* Setup › Command rules: the read-only rules of "Approve system-changing commands" and "Read-only on servers",
   read from this repository (src/command-gate.js), with a live check that uses the same classifier.
   Runs after the main page script and shares its globals ($, esc, api, guard). */
(() => {
  if (!$('crRules')) return;
  let catalog = null, checkTimer = 0, checkSeq = 0;
  const mark = (ok) => ok ? '<span class="cr-ok" aria-label="read-only">✓</span>' : '<span class="cr-ask" aria-label="needs approval">⚠</span>';

  function render() {
    if (!catalog) return;
    const q = $('crFilter').value.trim().toLowerCase(), has = (...t) => !q || t.join(' ').toLowerCase().includes(q);
    const always = catalog.always.filter((n) => has(n)), conditional = catalog.conditional.filter((r) => has(r.name, r.allows));
    $('crSource').textContent = catalog.source;
    $('crRules').innerHTML = `
      <section class="cr-section"><h3>Always read-only <span class="dim">${always.length}</span></h3>
        <p class="note">These programs only read, so they run without approval with any arguments.</p>
        <div class="cr-chips">${always.map((n) => `<code>${esc(n)}</code>`).join('') || '<span class="dim">No match</span>'}</div></section>
      <section class="cr-section"><h3>Read-only only in these forms <span class="dim">${conditional.length}</span></h3>
        <p class="note">Other forms of these commands need approval.</p>
        <table class="cr-table"><tbody>${conditional.map((r) => `<tr><td><code>${esc(r.name)}</code></td><td>${esc(r.allows)}</td></tr>`).join('') || '<tr><td class="dim">No match</td></tr>'}</tbody></table></section>
      <section class="cr-section"><h3>Judged by what they run</h3>
        <table class="cr-table"><tbody>${catalog.wrappers.map((w) => `<tr><td><code>${esc(w.name)}</code></td><td>${esc(w.note)}</td></tr>`).join('')}</tbody></table></section>
      <section class="cr-section"><h3>Always need approval</h3>
        <table class="cr-table"><tbody>${catalog.alwaysAsk.map((x) => `<tr><td>${esc(x.what)}</td><td class="dim">${esc(x.why)}</td></tr>`).join('')}</tbody></table>
        <p class="note">${esc(catalog.combined)}</p><p class="note">${esc(catalog.powershell)}</p></section>`;
  }
  async function check() {
    const command = $('crCommand').value, seq = ++checkSeq;
    if (!command.trim()) { $('crResult').innerHTML = ''; return; }
    try {
      const r = await api('command-rules/check', 'POST', { command, shell: $('crShell').value });
      if (seq !== checkSeq) return;
      $('crResult').innerHTML = `<div class="cr-verdict ${r.readOnly ? 'ok' : 'ask'}">${mark(r.readOnly)}<b>${r.readOnly ? 'Runs without approval' : 'Needs approval'}</b>
          <span class="dim">${r.readOnly ? 'read-only' : `${esc(r.reason.replace(/^not on the read-only list: /, 'not read-only: '))} · with Read-only on servers it is refused`}</span></div>
        ${r.parts ? `<ol class="approval-parts">${r.parts.map((p) => `<li class="${p.readOnly ? 'ro' : 'change'}"><span class="mark">${p.readOnly ? '✓' : '⚠'}</span><code>${esc(p.text)}</code>${p.readOnly ? '' : `<small>${esc(p.reason.replace(/^not on the read-only list: /, ''))}</small>`}</li>`).join('')}</ol>` : ''}`;
    } catch (e) { if (seq === checkSeq) $('crResult').innerHTML = `<p class="inv-act-error">${esc(e.message)}</p>`; }
  }
  window.renderCommandRules = guard(async () => { if (!catalog) catalog = await api('command-rules'); render(); });
  $('crFilter').oninput = render;
  $('crCommand').oninput = () => { clearTimeout(checkTimer); checkTimer = setTimeout(check, 200); };
  $('crShell').onchange = check;
  for (const b of document.querySelectorAll('[data-cr-example]')) b.onclick = () => { $('crCommand').value = b.dataset.crExample; check(); };
  // Opened straight from #commandrules: Setup showed this page before this script loaded.
  if ($('v-commandrules').classList.contains('on')) window.renderCommandRules();
})();
