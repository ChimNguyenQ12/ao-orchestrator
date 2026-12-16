import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

// Pane controls of the SSH workspace, with a fake DOM: no browser, terminal or SSH account.
function element() {
  const props = new Map();
  return { value: '', hidden: false, style: { setProperty: (k, v) => props.set(k, v), getPropertyValue: (k) => props.get(k) || '' }, props };
}
const elements = new Map();
const context = { window: {}, WebSocket: { OPEN: 1 }, requestAnimationFrame: () => {}, localStorage: { setItem() {} },
  document: { getElementById: (id) => elements.get(id) || elements.set(id, element()).get(id) } };
vm.runInNewContext(fs.readFileSync(new URL('../ui/ssh-workspace.js', import.meta.url), 'utf8'), context);

function workspace(ids, layout) {
  const ui = Object.create(context.window.SSHWorkspace.prototype);
  Object.assign(ui, { sessions: new Map(), visible: [...ids], active: ids[0], layout, notices: [], arranged: 0,
    notify(text) { this.notices.push(text); }, arrange() { this.arranged++; }, fit() {}, activate(id) { this.active = id; } });
  for (const id of ids) ui.sessions.set(id, { info: { id, title: id, target: { host: id } }, term: { focus() {} } });
  return ui;
}

test('+ opens the chosen host directly right of its pane, in the tab order too, growing the layout', async () => {
  const ui = workspace(['a', 'b'], 'columns');
  ui.open = async (target) => { ui.sessions.set('new', { info: { id: 'new', title: target.host }, term: { focus() {} } }); return 'new'; };
  await ui.openBeside(ui.sessions.get('a'), { host: 'db1', user: 'ops' });
  assert.deepEqual([...ui.visible], ['a', 'new', 'b']); assert.deepEqual([...ui.sessions.keys()], ['a', 'new', 'b']);
  assert.equal(ui.layout, 'grid'); assert.equal(ui.active, 'new');
});

test('Alt+arrows swap the focused pane with its neighbour; the ends say so instead of wrapping', () => {
  const ui = workspace(['a', 'b', 'c'], 'grid');
  ui.active = 'b'; ui.moveActive(1);
  assert.deepEqual([...ui.visible], ['a', 'c', 'b']); assert.deepEqual([...ui.sessions.keys()], ['a', 'c', 'b']);
  ui.moveActive(1); assert.match(ui.notices.at(-1), /last/); assert.deepEqual([...ui.visible], ['a', 'c', 'b']);
});

test('Shift+arrows widen or narrow the focused column and push the others', () => {
  const ui = workspace(['a', 'b'], 'columns');
  ui.paneColumns = new Map([['a', { col: 0, cols: 2 }], ['b', { col: 1, cols: 2 }]]);
  ui.resizeActive(1); assert.equal(elements.get('sshPanels').props.get('--split-x'), '55%');
  ui.active = 'b'; ui.resizeActive(1); ui.resizeActive(1); assert.equal(elements.get('sshPanels').props.get('--split-x'), '45%');
  const wide = workspace(['a', 'b', 'c', 'd', 'e', 'f'], 'grid6');
  wide.active = 'b'; wide.paneColumns = new Map([['b', { col: 1, cols: 3, wide: true }]]);
  wide.resizeActive(1); assert.deepEqual([...wide.colWeights['grid6:3']], [1, 1.25, 1]); assert.equal(wide.arranged, 1);
  const single = workspace(['a'], 'single'); single.paneColumns = new Map([['a', { col: 0, cols: 1 }]]);
  single.resizeActive(1); assert.match(single.notices.at(-1), /single column/);
});
