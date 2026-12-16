/* Setup › Shortcuts: view and change the terminal workspace keys (window.AOShortcuts, saved in this browser).
   Runs after the main page script and shares its globals ($, esc, toast, appConfirm). */
(() => {
  const K = window.AOShortcuts; if (!K || !$('scRows')) return;
  const WHERE = { terminal: 'While a terminal has focus', workspace: 'Anywhere in the SSH screen', fullscreen: 'In Fullscreen, at a shell prompt (vim, less, htop keep the key)' };
  let capturing = '', error = {};
  const kbd = (combo) => combo ? combo.split('+').map((p) => `<kbd>${esc(K.label(p))}</kbd>`).join('<span class="sc-plus">+</span>') : '<span class="faint">Off</span>';

  function render() {
    const keys = K.get();
    $('scRows').innerHTML = K.ACTIONS.map((a) => {
      const combo = keys[a.id], changed = combo !== a.keys, warn = combo ? K.warnings(combo) : [];
      const browserKey = a.where === 'workspace' && ['Ctrl+KeyT', 'Ctrl+KeyW', 'Ctrl+Tab', 'Ctrl+Shift+Tab'].includes(combo);
      return `<tr data-sc="${a.id}" class="${capturing === a.id ? 'capturing' : ''}">
        <td><b>${esc(a.label)}</b><div class="dim sc-where">${esc(WHERE[a.where])}${browserKey ? ' · the browser keeps this key outside Fullscreen' : ''}</div>
          ${error[a.id] ? `<div class="sc-error">${esc(error[a.id])}</div>` : ''}${warn.filter((w) => !(browserKey && /Browsers keep/.test(w))).map((w) => `<div class="sc-warn">⚠ ${esc(w)}</div>`).join('')}</td>
        <td class="sc-keys">${capturing === a.id ? '<span class="sc-press">Press the new keys… (Esc to cancel)</span>' : kbd(combo)}${changed ? `<div class="faint sc-default">Default: ${esc(K.label(a.keys))}</div>` : ''}</td>
        <td class="sc-actions"><button type="button" data-sc-change="${a.id}">${capturing === a.id ? 'Cancel' : 'Change'}</button>${combo ? `<button type="button" class="link" data-sc-off="${a.id}">Turn off</button>` : ''}${changed ? `<button type="button" class="link" data-sc-reset="${a.id}">Reset</button>` : ''}</td>
      </tr>`;
    }).join('');
  }
  window.renderShortcuts = render;

  // While a row waits for keys, the next combination is captured here (before the Setup dialog sees Esc).
  window.addEventListener('keydown', (e) => {
    if (!capturing) return;
    e.preventDefault(); e.stopPropagation();
    if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) { capturing = ''; return render(); }
    const combo = K.comboOf(e); if (!combo) return; // a lone modifier: wait for the key
    const id = capturing, bad = K.invalid(combo), keys = K.get();
    const clash = K.ACTIONS.find((a) => a.id !== id && keys[a.id] === combo);
    capturing = '';
    if (bad) error[id] = bad;
    else if (clash) error[id] = `${K.label(combo)} is already used by “${clash.label}”. Change or turn that one off first.`;
    else { delete error[id]; K.set(id, combo); toast(`${K.byId[id].label}: ${K.label(combo)}`); }
    render();
  }, true);

  $('scRows').onclick = (e) => {
    const change = e.target.closest('[data-sc-change]'), off = e.target.closest('[data-sc-off]'), reset = e.target.closest('[data-sc-reset]');
    if (change) { const id = change.dataset.scChange; capturing = capturing === id ? '' : id; delete error[id]; render(); return; }
    if (off) { K.set(off.dataset.scOff, ''); delete error[off.dataset.scOff]; return render(); }
    if (reset) {
      const id = reset.dataset.scReset, def = K.byId[id].keys, clash = K.ACTIONS.find((a) => a.id !== id && K.get()[a.id] === def);
      if (clash) { error[id] = `The default ${K.label(def)} is now used by “${clash.label}”. Change that one first.`; return render(); }
      K.set(id, undefined); delete error[id]; render();
    }
  };
  $('scResetAll').onclick = async () => {
    if (!await appConfirm('Restore every terminal shortcut to its default?')) return;
    K.resetAll(); error = {}; capturing = ''; render(); toast('Shortcuts restored to defaults');
  };
  $('studioSetup').addEventListener('close', () => { if (capturing) { capturing = ''; render(); } });

  // The empty SSH screen lists the current keys.
  function sshHints() {
    const box = document.querySelector('.ssh-empty-shortcuts'); if (!box) return;
    const keys = K.get(), item = (id, text) => keys[id] ? `<span>${kbd(keys[id])} ${esc(text)}</span>` : '';
    box.innerHTML = `<span><kbd>Select</kbd> Copy</span><span><kbd>Right-click</kbd> Paste</span><span><kbd>Shift</kbd><span class="sc-plus">+</span><kbd>Right-click</kbd> Menu</span>`
      + item('copy', 'Copy') + item('paste', 'Paste') + item('split', 'Split pane') + `<span><kbd>Ctrl</kbd><span class="sc-plus">+</span><kbd>C</kbd> Interrupt</span><span><kbd>Enter</kbd> Reconnect an ended session</span>`
      + '<span><a href="#shortcuts">All shortcuts…</a></span>';
  }
  sshHints();
  window.addEventListener('ao-shortcuts', () => { sshHints(); if ($('v-shortcuts').classList.contains('on')) render(); });
})();
