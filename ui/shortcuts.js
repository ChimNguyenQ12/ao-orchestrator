/* Terminal workspace shortcuts: defaults, the user's own bindings (saved in this browser) and key matching.
   Shared by the SSH/terminal workspace and Setup › Shortcuts. A combo is "Ctrl+Shift+KeyD": modifiers in the
   order Ctrl, Alt, Shift, Meta, then the KeyboardEvent.code of the key (layout independent). */
(() => {
  const STORE = 'ao.shortcuts';
  // where: 'terminal' = while a terminal has focus; 'workspace' = anywhere in the SSH screen;
  // 'fullscreen' = in Fullscreen only, and not inside full-screen programs (vim, less, htop keep the key).
  // Aliases work only while the action keeps its default key (Numpad zoom keys, Cmd on a Mac...).
  const ACTIONS = [
    { id: 'split', label: 'Split: open this host again beside the focused pane', keys: 'Ctrl+Shift+KeyD', where: 'terminal' },
    { id: 'newSession', label: 'New session to the same host', keys: 'Ctrl+KeyT', where: 'workspace', aliases: ['Meta+KeyT'] },
    { id: 'closeSession', label: 'Close the focused session', keys: 'Ctrl+KeyW', where: 'workspace', aliases: ['Meta+KeyW'] },
    { id: 'nextSession', label: 'Focus the next session', keys: 'Ctrl+Tab', where: 'workspace', aliases: ['Meta+Tab'] },
    { id: 'prevSession', label: 'Focus the previous session', keys: 'Ctrl+Shift+Tab', where: 'workspace', aliases: ['Shift+Meta+Tab'] },
    { id: 'widenPane', label: 'Widen the focused pane', keys: 'Shift+ArrowRight', where: 'fullscreen' },
    { id: 'narrowPane', label: 'Narrow the focused pane', keys: 'Shift+ArrowLeft', where: 'fullscreen' },
    { id: 'movePaneRight', label: 'Move the focused pane right', keys: 'Alt+ArrowRight', where: 'fullscreen' },
    { id: 'movePaneLeft', label: 'Move the focused pane left', keys: 'Alt+ArrowLeft', where: 'fullscreen' },
    { id: 'copy', label: 'Copy the selection (selecting with the mouse also copies); with nothing selected it stops the command like Ctrl+C', keys: 'Ctrl+Shift+KeyC', where: 'terminal', aliases: ['Meta+KeyC'] },
    { id: 'paste', label: 'Paste (right-click also pastes)', keys: 'Ctrl+Shift+KeyV', where: 'terminal', aliases: ['Meta+KeyV', 'Shift+Insert'] },
    { id: 'fontBigger', label: 'Bigger terminal text', keys: 'Ctrl+Equal', where: 'terminal', aliases: ['Ctrl+Shift+Equal', 'Ctrl+NumpadAdd'] },
    { id: 'fontSmaller', label: 'Smaller terminal text', keys: 'Ctrl+Minus', where: 'terminal', aliases: ['Ctrl+Shift+Minus', 'Ctrl+NumpadSubtract'] },
    { id: 'fontReset', label: 'Default terminal text size', keys: 'Ctrl+Digit0', where: 'terminal', aliases: ['Ctrl+Numpad0'] },
  ];
  const byId = Object.fromEntries(ACTIONS.map((a) => [a.id, a]));
  const MODS = /^(Control|Shift|Alt|Meta|OS)(Left|Right)?$/;
  // Ctrl+C always interrupts the running command in the terminal. No action may take it, including a binding
  // saved in this browser by an older version (copy used to answer Ctrl+C while text was selected).
  const RESERVED = { 'Ctrl+KeyC': 'Ctrl+C always interrupts the running command in the terminal' };

  function comboOf(e) {
    if (!e.code || MODS.test(e.code) || e.code === 'Unidentified') return '';
    return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta', e.code].filter(Boolean).join('+');
  }
  const NAMES = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Equal: '=', Minus: '-', Slash: '/', Backslash: '\\', Comma: ',', Period: '.',
    Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backquote: '`', Space: 'Space', Escape: 'Esc', NumpadAdd: 'Num +', NumpadSubtract: 'Num -' };
  const label = (combo) => !combo ? '—' : combo.split('+').map((p) => p === 'Meta' ? (/Mac/.test(typeof navigator === 'undefined' ? '' : navigator.platform || '') ? 'Cmd' : 'Win') : p.startsWith('Key') ? p.slice(3)
    : p.startsWith('Digit') ? p.slice(5) : p.startsWith('Numpad') && /\d$/.test(p) ? 'Num ' + p.slice(6) : NAMES[p] || p).join(' + ');

  function saved() { try { const v = JSON.parse(localStorage.getItem(STORE) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } }
  // A saved binding on a reserved key (an older Ctrl+C copy) falls back to the action's default.
  function get() { const own = saved(); return Object.fromEntries(ACTIONS.map((a) => [a.id, typeof own[a.id] === 'string' && !RESERVED[own[a.id]] ? own[a.id] : a.keys])); }
  function write(own) {
    try { localStorage.setItem(STORE, JSON.stringify(own)); } catch {}
    try { window.dispatchEvent(new Event('ao-shortcuts')); } catch {}
  }
  // "" turns an action off; undefined restores its default.
  function set(id, combo) {
    if (!byId[id]) throw new Error('Unknown shortcut');
    const own = saved();
    if (combo === undefined || combo === byId[id].keys) delete own[id]; else own[id] = combo;
    write(own);
  }
  function resetAll() { write({}); }
  /** The action bound to this key event, or null. */
  function match(e) {
    const combo = comboOf(e); if (!combo || RESERVED[combo]) return null;
    const keys = get();
    for (const a of ACTIONS) if (keys[a.id] === combo || (keys[a.id] === a.keys && a.aliases?.includes(combo))) return a.id;
    return null;
  }
  // Why a key may be a poor choice: what shells/editors use it for, or that the browser keeps it.
  const TERMINAL = { KeyA: 'start of line', KeyB: 'cursor back / tmux prefix', KeyC: 'interrupt (stops the running command)', KeyD: 'EOF: logs out of an empty shell, ends input; half-page down in vim and less',
    KeyE: 'end of line', KeyF: 'cursor forward', KeyH: 'backspace', KeyK: 'delete to end of line', KeyL: 'clear screen', KeyN: 'next history entry', KeyO: 'run and fetch next history line',
    KeyP: 'previous history entry', KeyQ: 'resume output (XON)', KeyR: 'search history', KeyS: 'pause output (XOFF) / forward search', KeyT: 'swap characters', KeyU: 'delete line',
    KeyV: 'insert next key literally; vim visual block', KeyW: 'delete previous word', KeyX: 'command prefix in emacs / nano', KeyY: 'paste deleted text', KeyZ: 'suspend the running program',
    BracketLeft: 'Escape', Backslash: 'quit (SIGQUIT)', Slash: 'undo in bash' };
  const BROWSER = ['Ctrl+KeyT', 'Ctrl+KeyW', 'Ctrl+KeyN', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+Shift+KeyT', 'Ctrl+Shift+KeyN', 'Ctrl+Shift+KeyW', 'Meta+KeyT', 'Meta+KeyW', 'Meta+KeyN'];
  function warnings(combo) {
    const out = [], parts = combo.split('+'), code = parts.at(-1), mods = parts.slice(0, -1);
    if (mods.length === 1 && mods[0] === 'Ctrl' && TERMINAL[code]) out.push(`Terminal programs use Ctrl+${label(code)} (${TERMINAL[code]}); they will no longer receive it.`);
    if (mods.length === 1 && mods[0] === 'Alt' && /^Key[BDFUL]$/.test(code)) out.push(`Shells use Alt+${label(code)} to edit the line (word moves); they will no longer receive it.`);
    if (BROWSER.includes(combo)) out.push('Browsers keep this key for themselves; it only reaches the app in Fullscreen (Chrome or Edge).');
    return out;
  }
  // A shortcut needs a modifier (or an F-key), so plain typing never triggers one.
  function invalid(combo) {
    if (!combo) return 'Press a key combination';
    if (RESERVED[combo]) return RESERVED[combo];
    const parts = combo.split('+'), code = parts.at(-1);
    if (parts.length === 1 && !/^F\d{1,2}$/.test(code)) return 'Use a modifier key (Ctrl, Alt, Shift or Win/Cmd) with this key';
    if (parts.length === 2 && parts[0] === 'Shift' && /^(Key|Digit)/.test(code)) return 'Shift with a letter or digit types a character; add Ctrl or Alt';
    if (code === 'Escape' && parts.length === 1) return 'Esc is reserved for leaving Fullscreen and closing dialogs';
    return '';
  }
  window.AOShortcuts = { ACTIONS, byId, comboOf, label, get, set, resetAll, match, warnings, invalid };
})();
