import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

// Keyword highlighting in the terminal, with a fake xterm buffer: no browser or SSH account.
const store = new Map();
const context = { window: {}, document: { getElementById: () => null }, setTimeout, clearTimeout,
  localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) } };
vm.runInNewContext(fs.readFileSync(new URL('../ui/ssh-workspace.js', import.meta.url), 'utf8'), context);
const { matches, TerminalHighlighter } = context.window.SSHHighlight;
// Arrays from the vm context have another prototype: copy them into this realm before comparing.
const words = (text) => JSON.parse(JSON.stringify(matches(text).map(([a, b, color]) => [text.slice(a, b), color])));
const color = (name) => context.window.SSHHighlight.rules.find((r) => r.name === name).color;

test('cqlsh output: warnings, deprecated, quoted values, IPs, timestamps and CQL keywords get colours', () => {
  const warn = words('dclocal_read_repair_chance table option has been deprecated and will be removed in version 4.0');
  assert.deepEqual(warn, [['deprecated', color('warning')]]);
  assert.deepEqual(words("AND caching = {'keys': 'ALL', 'rows_per_partition': 'NONE'}").map((w) => w[0]),
    ['AND', "'keys'", "'ALL'", "'rows_per_partition'", "'NONE'"]);
  assert.deepEqual(words('Connected to Test Cluster at 127.0.0.1:9042.'), [['Connected', color('ok')], ['127.0.0.1:9042', color('ip')]]);
  assert.deepEqual(words("insert into t (id) values ('-1', textAsBlob('ffffff'), '2026-08-01+1140')").map((w) => w[0]), ["'-1'", "'ffffff'", "'2026-08-01+1140'"], 'lower-case CQL stays plain; quoted values are one colour');
  assert.deepEqual(words('INSERT INTO t VALUES (1)').map((w) => w[0]), ['INSERT', 'INTO', 'VALUES']);
  assert.deepEqual(words('2026-11-27 14:43:46,120 ERROR [main] Connection refused').map((w) => w[0]), ['2026-11-27 14:43:46,120', 'ERROR', 'refused']);
  // Plain words inside other words stay plain; lower-case SQL words in prose are not keywords.
  assert.deepEqual(words('errorless okay tokens and select from the list'), []);
  assert.deepEqual(words('version 10.0.0.300 is not an address'), []);
});

function fakeTerminal(lines, { colored = new Set(), type = 'normal' } = {}) {
  const decorations = [], markers = [];
  const buffer = { type, baseY: 0, cursorY: lines.length - 1, getNullCell: () => null,
    getLine: (y) => lines[y] === undefined ? undefined : { length: 80, translateToString: () => lines[y].replace(/\s+$/, ''),
      getCell: (x) => ({ getWidth: () => 1, getChars: () => lines[y][x] || '', isFgDefault: () => !colored.has(`${y}:${x}`) }) } };
  const term = { rows: lines.length, buffer: { active: buffer },
    registerMarker(offset) { const m = { line: buffer.baseY + buffer.cursorY + offset, isDisposed: false, dispose() { this.isDisposed = true; m.line = -1; } }; markers.push(m); return m; },
    registerDecoration(o) { decorations.push(o); return {}; } };
  return { term, decorations, markers, lines };
}

test('decorations cover only cells the program left in the default colour, on the right line', () => {
  // The program already coloured "failed" itself (cells 8..13 of line 1): leave it alone.
  const g = fakeTerminal(['$ systemctl status nginx', 'Active: failed since 10:00:01', 'WARNING: disk'], { colored: new Set([8, 9, 10, 11, 12, 13].map((x) => `1:${x}`)) });
  const h = new TerminalHighlighter(g.term); h.scan();
  const shown = g.decorations.map((d) => [d.marker.line, g.lines[d.marker.line].slice(d.x, d.x + d.width), d.foregroundColor]);
  assert.deepEqual(shown, [[1, '10:00:01', color('time')], [2, 'WARNING', color('warning')]]);
  // An unchanged screen is not decorated twice; a redrawn line is replaced.
  h.scan(); assert.equal(g.decorations.length, 2);
  g.lines[2] = 'all OK'; h.scan();
  assert.equal(g.markers.filter((m) => !m.isDisposed).length, 2);
  assert.deepEqual(g.decorations.slice(2).map((d) => g.lines[2].slice(d.x, d.x + d.width)), ['OK']);
});

test('Setup › Terminal colors: a template, the user\'s own colours on top, and groups switched off', () => {
  const H = context.window.SSHHighlight;
  try {
    assert.equal(H.theme().background, '#101012', 'the default template is the original look');
    H.save({ template: 'paper' });
    const paper = H.templates.find((t) => t.id === 'paper');
    assert.equal(H.theme().background, paper.theme.background);
    assert.deepEqual(words('ERROR at 10.0.0.1'), [['ERROR', paper.colors.error], ['10.0.0.1', paper.colors.ip]]);
    // Own changes win over the template; the cursor text colour follows a changed background.
    H.save({ template: 'paper', colors: { error: '#123456', bogus: '#ffffff' }, theme: { background: '#000000', foreground: 'red' }, off: ['ip', 'nope'] });
    assert.deepEqual(words('ERROR at 10.0.0.1'), [['ERROR', '#123456']], 'a switched-off group is not coloured');
    assert.equal(H.theme().background, '#000000'); assert.equal(H.theme().cursorAccent, '#000000');
    assert.equal(H.theme().foreground, paper.theme.foreground, 'values that are not colours are ignored');
    store.set('ao.ssh.colors', '{not json'); assert.equal(H.settings().template, 'night');
  } finally { store.delete('ao.ssh.colors'); }
  assert.deepEqual(words('ERROR'), [['ERROR', color('error')]]);
});

test('full-screen programs and the Colors switch turn highlighting off', () => {
  const alt = fakeTerminal(['error in vim buffer'], { type: 'alternate' });
  new TerminalHighlighter(alt.term).scan(); assert.equal(alt.decorations.length, 0);
  const f = fakeTerminal(['fatal: not a git repository']);
  const h = new TerminalHighlighter(f.term);
  store.set('ao.ssh.highlight', '0'); h.scan(); assert.equal(f.decorations.length, 0);
  store.delete('ao.ssh.highlight'); h.refresh(); assert.ok(f.decorations.length > 0);
  h.clear(); assert.ok(f.markers.every((m) => m.isDisposed));
});
