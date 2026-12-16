import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
function harness(count = 3) {
  const fields = new Map();
  const $ = id => {
    if (!fields.has(id)) fields.set(id, { value: '', innerHTML: '', textContent: '', style: {}, scrollTop: 0, querySelectorAll: () => [] });
    return fields.get(id);
  };
  const notices = [];
  const context = vm.createContext({ $, mode: 'single', task: { access: 'read', rules: [] }, taskWs: [{ id: 'folder', write: false }], workers: [], workflow: 'custom',
    ssh: { hosts: Array.from({ length: count }, (_, i) => ({ name: 'server-' + i, host: `10.0.0.${i + 1}`, user: 'ops', port: '22' })), credentials: [{ id: 'login', label: 'Ops login', user: 'ops' }], vault: { unlocked: true } },
    state: { agents: [{ id: 'fixture', policy: {} }] },
    esc: value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    toast: value => notices.push(value), renderTaskPolicy() {}, renderTargetsSummary() {}, taskSync: [],
  });
  vm.runInContext(html.slice(html.indexOf('let taskHosts = [];'), html.indexOf("$('fAccess').onclick")), context);
  vm.runInContext(html.slice(html.indexOf('function formSettings()'), html.indexOf('function applySettings(')), context);
  const selected = () => JSON.parse(vm.runInContext('JSON.stringify(taskHosts)', context));
  const check = (index, checked) => {
    const host = context.ssh.hosts[index];
    const input = { checked, dataset: { hostCheck: vm.runInContext('hostKey', context)(host) } };
    $('fHostList').onchange({ target: { closest: selector => selector === '[data-host-check]' ? input : null } });
  };
  return { $, context, selected, check, notices };
}

test('servers and folders appear above optional setups and agent configuration, outside collapsed options', () => {
  const form = html.slice(html.indexOf('id="compose"'), html.indexOf('id="detail"'));
  for (const id of ['fHostRow', 'fWsRow']) {
    assert.equal([...html.matchAll(new RegExp(`id="${id}"`, 'g'))].length, 1);
    assert.ok(form.indexOf(`id="${id}"`) < form.indexOf('Saved setups (optional)'));
    assert.ok(form.indexOf(`id="${id}"`) < form.indexOf('id="fMode"'));
  }
  assert.doesNotMatch(form.slice(form.indexOf('Context, files, and options')), /id="fHostRow"|id="fWsRow"/);
});

test('checking multiple servers retains their logins and serializes all selected targets with folders', () => {
  const { $, context, selected, check } = harness();
  check(0, true); check(1, true); check(0, true);
  assert.equal(selected().length, 2); assert.equal(context.task.access, 'full');
  const login = { dataset: { hostLogin: '0' }, value: 'login' };
  $('fHostList').onchange({ target: { closest: selector => selector === '[data-host-login]' ? login : null } });
  $('fHostSearch').value = 'server-1'; $('fHostSearch').oninput();
  assert.match($('fHostList').innerHTML, /server-1/); assert.doesNotMatch($('fHostList').innerHTML, /server-0/);
  assert.equal(selected()[0].credentialId, 'login', 'filtering preserves selection and login');
  const settings = JSON.parse(vm.runInContext('JSON.stringify(formSettings())', context));
  assert.equal(settings.hosts.length, 2); assert.equal(settings.hosts[0].credentialId, 'login'); assert.equal(settings.workspaces[0].id, 'folder');
  check(1, false); assert.equal(selected().length, 1); assert.equal(selected()[0].credentialId, 'login');
});

test('locking the selected working folder is optional and local', () => {
  const { $, context, check } = harness();
  assert.match(html, /id="fWorkingFolder"[^]*?<input type="checkbox" id="fLockWorkspace" aria-describedby="fLockWorkspaceNote">/);
  const settings = () => vm.runInContext('formSettings()', context);
  assert.equal(settings().lockWorkspace, false);
  $('fWorkingFolder').value = 'folder';
  $('fLockWorkspace').checked = true;
  assert.equal(settings().workingFolder, 'folder');
  assert.equal(settings().lockWorkspace, true);
  check(0, true);
  assert.equal($('btnWorkingFolderBrowse').disabled, true);
  assert.equal($('fLockWorkspace').disabled, true);
  assert.equal(settings().lockWorkspace, false);
  check(0, false);
  assert.equal($('btnWorkingFolderBrowse').disabled, false);
  assert.equal($('fLockWorkspace').disabled, false);
  assert.equal(settings().lockWorkspace, false);
});

test('default credentials apply to inherited hosts while explicit selections stay independent', () => {
  const { $, context, selected, check } = harness();
  context.ssh.credentials.push({ id: 'own', label: 'Host login', user: 'admin' }, { id: 'next', label: 'Next login', user: 'deploy' });
  const settings = () => JSON.parse(vm.runInContext('JSON.stringify(formSettings())', context));
  const chooseDefault = id => { $('fHostDefaultLogin').value = id; $('fHostDefaultLogin').onchange(); };
  chooseDefault('login'); check(0, true); check(1, true);
  assert.deepEqual(settings().hosts.map(h => h.credentialId), ['login', 'login']);
  // An explicit choice identical to the default must still remain an override later.
  const login = { dataset: { hostLogin: '1' }, value: 'login' };
  $('fHostList').onchange({ target: { closest: s => s === '[data-host-login]' ? login : null } });
  chooseDefault('next'); check(2, true);
  assert.deepEqual(settings().hosts.map(h => h.credentialId), ['next', 'login', 'next']);
  assert.deepEqual(selected().map(h => h.credentialId), ['', 'login', '']);
  assert.equal(settings().hostLoginSettings.defaultCredentialId, 'next');
  assert.deepEqual(settings().hostLoginSettings.hosts.map(h => h.credentialId), ['', 'login', '']);
  $('fHostSearch').value = 'server-1'; $('fHostSearch').oninput();
  assert.deepEqual(settings().hosts.map(h => h.credentialId), ['next', 'login', 'next']);
  chooseDefault('');
  assert.deepEqual(settings().hosts.map(h => h.credentialId || ''), ['', 'login', '']);
  chooseDefault('next'); context.ssh.vault.unlocked = false; vm.runInContext('renderHosts()', context);
  assert.equal($('fHostDefaultLogin').value, 'next', 'locking the vault must not silently clear the selected default');
  assert.match($('fHostDefaultLogin').innerHTML, /unavailable/);
});

test('select shown respects filters and the 32-server limit without silently selecting part of a request', () => {
  const { $, context, selected, notices } = harness(33);
  $('btnHostSelect').onclick(); assert.equal(selected().length, 0); assert.match(notices[0], /At most 32/);
  $('fHostSearch').value = 'server-2'; $('btnHostSelect').onclick();
  assert.ok(selected().length >= 1 && selected().every((h) => h.name.includes('server-2')));
  $('btnHostClear').onclick();
  context.mode = 'single'; $('fHostSearch').value = 'server-1'; $('btnHostSelect').onclick();
  assert.ok(selected().length > 8, 'a single-agent task may reach more than 8 servers');
  assert.match($('fHostNote').innerHTML, new RegExp(`${selected().length} selected`));
  $('btnHostClear').onclick(); assert.equal(selected().length, 0); assert.equal($('btnHostClear').disabled, true);
  assert.match($('fHostNote').innerHTML, /No server connection is granted/);
});

test('team selection stops at 32 and restored targets remain selectable after inventory removal', () => {
  const { $, context, selected, check, notices } = harness(33); context.mode = 'team';
  for (let i = 0; i < 32; i++) check(i, true);
  check(32, true); assert.equal(selected().length, 32); assert.match(notices.at(-1), /At most 32/);
  context.ssh.hosts = []; vm.runInContext('renderHosts()', context);
  assert.equal(($('fHostList').innerHTML.match(/type="checkbox"/g) || []).length, 32);
  assert.equal(($('fHostList').innerHTML.match(/ checked/g) || []).length, 32);
  $('btnHostClear').onclick(); assert.match($('fHostList').innerHTML, /Add servers in Inventory/);
  assert.equal($('fHostRow').style.display, '', 'empty server picker remains discoverable');
});
