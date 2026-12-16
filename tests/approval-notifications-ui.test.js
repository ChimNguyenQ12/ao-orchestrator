import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('// Approval web notifications.'), html.indexOf('// End approval web notifications.'));

function harness({ permission = 'default', saved, secure = true, supported = true, fail = false } = {}) {
  const notifications = [], notices = [], opened = [], revealed = [], stored = new Map();
  const button = { disabled: false, attributes: {}, setAttribute(key, value) { this.attributes[key] = value; } };
  if (saved !== undefined) stored.set('ao.approvalAlerts', saved);
  let requests = 0, answer = 'granted', focused = 0, routed = 0, planFocused = 0;
  class Notification {
    static permission = permission;
    static async requestPermission() { requests++; this.permission = answer; return answer; }
    constructor(title, options) {
      if (fail) throw new TypeError('Notifications unavailable');
      this.title = title; this.options = options; this.closed = false; notifications.push(this);
    }
    close() { this.closed = true; }
  }
  const context = vm.createContext({ Notification,
    window: { Notification: supported ? Notification : undefined, isSecureContext: secure, focus() { focused++; } },
    document: { fullscreenElement: null },
    localStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
    $: id => id === 'approvalAlerts' ? button : { querySelector: () => ({ focus() { planFocused++; } }) },
    state: { teams: [], runs: [] }, teamView: null, detail: null, allApprovals: [], sel: null,
    toast: message => notices.push(message), guard: fn => async (...args) => fn(...args),
    route() { routed++; }, revealTaskApproval: id => revealed.push(id),
    openSel: async (target, view) => { context.sel = target; opened.push({ target, view }); },
  });
  vm.runInContext(source, context);
  return { context, button, Notification, notifications, notices, opened, revealed, stored,
    answer(value) { answer = value; }, requests: () => requests, focused: () => focused, routed: () => routed, planFocused: () => planFocused };
}
const command = (id, teamId = 'team-one') => ({ id, teamId, runId: 'worker', agentName: 'Fixture', command: 'DO NOT SHOW COMMAND CONTENT', title: 'Review changes' });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('permission is requested only from the bell; pending commands are grouped and deduplicated across polls', async () => {
  const h = harness();
  h.context.allApprovals = [command('one'), command('two')];
  h.context.syncApprovalNotifications();
  assert.equal(h.requests(), 0); assert.equal(h.notifications.length, 0);
  await h.button.onclick();
  assert.equal(h.requests(), 1); assert.equal(h.stored.get('ao.approvalAlerts'), '1');
  assert.equal(h.button.attributes['aria-pressed'], 'true'); assert.equal(h.notifications.length, 1);
  assert.match(h.notifications[0].options.body, /2 commands waiting for approval/);
  assert.doesNotMatch(h.notifications[0].options.body, /DO NOT SHOW/);
  for (let i = 0; i < 4; i++) h.context.syncApprovalNotifications();
  assert.equal(h.notifications.length, 1);
  h.context.allApprovals.push(command('three')); h.context.syncApprovalNotifications();
  assert.equal(h.notifications.length, 2); assert.equal(h.notifications[0].closed, true);
  assert.equal(h.notifications[1].options.tag, h.notifications[0].options.tag);
  h.context.allApprovals = []; h.context.syncApprovalNotifications();
  assert.equal(h.notifications[1].closed, true);
});

test('notification clicks focus the window and review the exact command without granting approval', async () => {
  const h = harness({ permission: 'granted', saved: '1' });
  h.context.allApprovals = [command('one')]; h.context.syncApprovalNotifications();
  h.notifications[0].onclick(); await tick();
  assert.equal(h.focused(), 1); assert.equal(h.routed(), 1);
  assert.deepEqual(h.opened, [{ target: 'team:team-one', view: 'workflow' }]);
  assert.deepEqual(h.revealed, ['one']); assert.equal(h.notifications[0].closed, true);
  h.context.allApprovals = [command('solo', null)]; h.context.syncApprovalNotifications();
  h.notifications[1].onclick(); await tick();
  assert.deepEqual(h.opened.at(-1), { target: 'worker', view: 'commands' });
  assert.equal(h.revealed.at(-1), 'solo');
  h.context.allApprovals = [];
  h.notifications[1].onclick(); await tick();
  assert.equal(h.opened.length, 2, 'resolved requests must not reopen an obsolete approval');
});

test('team and standalone plans notify, open their approval controls, and clear when approved', async () => {
  const h = harness({ permission: 'granted', saved: '1' });
  h.context.state.teams = [{ id: 'team-one', title: 'Team fixture', status: 'awaiting' }];
  h.context.state.runs = [{ id: 'run-one', title: 'Solo fixture', status: 'done', awaitingApproval: true }];
  h.context.syncApprovalNotifications(); assert.equal(h.notifications.length, 2);
  assert.ok(h.notifications.every(n => /plan is ready/.test(n.options.body)));
  h.notifications[0].onclick(); await tick();
  h.notifications[1].onclick(); await tick();
  assert.deepEqual(h.opened, [{ target: 'team:team-one', view: 'workflow' }, { target: 'run-one', view: 'output' }]);
  assert.equal(h.planFocused(), 1);
  h.context.state.teams[0].status = 'running'; h.context.state.runs[0].approvedRun = 'next-run';
  h.context.syncApprovalNotifications(); assert.ok(h.notifications.every(n => n.closed));
});

test('the latest opened plan status overrides a stale task list', () => {
  const h = harness({ permission: 'granted', saved: '1' });
  h.context.state.teams = [{ id: 'team-one', status: 'awaiting' }];
  h.context.teamView = { team: { id: 'team-one', status: 'running' } };
  h.context.syncApprovalNotifications(); assert.equal(h.notifications.length, 0);
  h.context.teamView.team.status = 'awaiting'; h.context.syncApprovalNotifications();
  assert.equal(h.notifications.length, 1);
});

test('alerts can be disabled and re-enabled without asking permission again', async () => {
  const h = harness({ permission: 'granted', saved: '1' });
  h.context.allApprovals = [command('one')]; h.context.syncApprovalNotifications();
  await h.button.onclick();
  assert.equal(h.stored.get('ao.approvalAlerts'), '0'); assert.equal(h.notifications[0].closed, true);
  h.context.allApprovals.push(command('two')); h.context.syncApprovalNotifications();
  assert.equal(h.notifications.length, 1);
  await h.button.onclick();
  assert.equal(h.notifications.length, 2); assert.equal(h.requests(), 0);
});

test('denied and dismissed permissions leave alerts off with actionable feedback', async () => {
  const denied = harness({ permission: 'denied' });
  await denied.button.onclick();
  assert.equal(denied.requests(), 0); assert.match(denied.notices.at(-1), /site settings/);
  assert.equal(denied.button.attributes['aria-pressed'], 'false');
  const dismissed = harness(); dismissed.answer('default'); await dismissed.button.onclick();
  assert.equal(dismissed.requests(), 1); assert.equal(dismissed.notifications.length, 0);
  assert.equal(dismissed.button.attributes['aria-pressed'], 'false');
});

test('unsupported and insecure contexts disable the bell; revoked permission clears existing notifications', () => {
  for (const options of [{ supported: false }, { secure: false }]) {
    const h = harness(options); assert.equal(h.button.disabled, true); assert.equal(h.requests(), 0);
  }
  const h = harness({ permission: 'granted', saved: '1' });
  h.context.allApprovals = [command('one')]; h.context.syncApprovalNotifications();
  h.Notification.permission = 'denied'; h.context.syncApprovalNotifications();
  assert.equal(h.notifications[0].closed, true); assert.equal(h.button.attributes['aria-pressed'], 'false');
});

test('an unavailable notification backend does not break approval polling or repeatedly notify', () => {
  const h = harness({ permission: 'granted', saved: '1', fail: true });
  h.context.allApprovals = [command('one')];
  assert.doesNotThrow(() => h.context.syncApprovalNotifications());
  assert.doesNotThrow(() => h.context.syncApprovalNotifications());
  assert.equal(h.button.disabled, true); assert.equal(h.notices.length, 1);
});
