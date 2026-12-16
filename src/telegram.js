import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { HOME_DIR, getAgent, loadAgents, cleanModel } from './agents.js';
import { runsDir } from './runner.js';
import { atomicJson, readJson, acquireLease } from './storage.js';
import { registerSecret, scrubSecrets } from './runtime.js';
import { redact } from './session.js';

const END = ['done', 'partial', 'failed', 'timeout', 'cancelled', 'lost'];
const HELP = 'Send a goal to delegate a task.\n/new — new conversation\n/status — progress\n/cancel — cancel the current run and queued messages\n/agent <id> [model] — select an agent\n/team [id1 id2 ...] — use a team; the first agent leads\n/help — help\nFile editing access can only be changed on the application Telegram page.';
export function splitMessage(text, limit = 3800) {
  const parts = []; let part = '';
  for (const char of String(text || '(No content)')) {
    if (part.length + char.length > limit) { parts.push(part); part = ''; }
    part += char;
  }
  if (part) parts.push(part);
  return parts;
}
const configPath = (cwd) => path.join(HOME_DIR, 'telegram', createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 24) + '.json');
const cleanId = (value) => /^[1-9]\d{0,15}$/.test(String(value || '')) && Number.isSafeInteger(Number(value)) ? String(value) : '';
const safeError = (error) => scrubSecrets(error?.message || error).slice(0, 500);

// Telegram is an adapter only: all task execution goes through the same gateway
// as the UI. Secrets stay in memory (or the launching environment), never config.
export function createTelegram({ gateway, transport, autoStart = true, deliveryIntervalMs = 1000, pollingEnabled = true }) {
  const cwd = gateway.cwd;
  const file = path.join(path.dirname(runsDir(cwd)), 'telegram.json');
  const cfgFile = configPath(cwd);
  let config = readJson(cfgFile, { ownerId: '', agent: 'claude', model: '', access: 'read', enabled: false, workers: [] });
  let data = readJson(file, { offset: 0, botId: '', inbox: [], outbox: [], approvals: {}, watches: [], current: null, selection: null });
  let token = '', running = false, bot = null, error = '', controller = null, timer = null, pollPromise = null, ticking = false, polling = false, lease = null, nextPoll = 0, nextDelivery = 0;
  const persist = () => atomicJson(file, data);
  const saveConfig = () => atomicJson(cfgFile, config);
  function status() {
    return { running, connected: !!bot, bot: bot ? { username: bot.username, id: bot.id } : null,
      agents: loadAgents().map(({ id, name }) => ({ id, name })),
      hasToken: !!token || !!process.env.AO_TELEGRAM_BOT_TOKEN, config: { ...config }, error,
      pending: data.inbox.filter((x) => ['pending', 'processing'].includes(x.status)).length,
      deliveries: data.outbox.filter((x) => x.status !== 'sent').length,
      failedDeliveries: data.outbox.filter((x) => x.status === 'failed').length,
      current: data.current, recent: data.outbox.slice(-6).map(({ text, status }) => ({ text, status })) };
  }
  async function call(method, payload = {}, signal) {
    if (transport) return transport(method, payload, signal);
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: signal || AbortSignal.timeout(35_000),
    });
    const body = await response.json();
    if (!body.ok) {
      const e = new Error(`Telegram ${body.error_code || response.status}: ${scrubSecrets(body.description || 'API request failed')}`);
      e.code = body.error_code || response.status; e.retryAfter = body.parameters?.retry_after; throw e;
    }
    return body.result;
  }
  function enqueue(key, chatId, text, buttons) {
    const parts = splitMessage(redact(text));
    parts.forEach((part, i) => {
      const id = `${key}:${i}`;
      if (!data.outbox.some((x) => x.id === id)) data.outbox.push({ id, chatId: String(chatId), text: part,
        buttons: i === parts.length - 1 ? buttons : undefined, status: 'pending', attempts: 0, nextAt: 0 });
    });
    persist();
  }
  function watch(kind, id, chatId) {
    data.current = { kind, id, chatId: String(chatId) };
    if (!data.watches.some((x) => x.kind === kind && x.id === id)) data.watches.push({ kind, id, chatId: String(chatId), notice: '', done: false });
    persist();
  }
  function selection() {
    return data.selection || { mode: 'single', agent: config.agent, model: config.model, workers: config.workers };
  }
  async function processItem(item) {
    const key = `update:${data.botId}:${item.id}`;
    const reply = (text) => enqueue(key, item.chatId, text);
    if (item.callback) {
      const match = /^(a|c):([a-f0-9]{32})$/.exec(item.callback.data || '');
      const approval = match && data.approvals[match[2]];
      if (!approval || approval.ownerId !== item.ownerId || approval.chatId !== item.chatId || approval.used || approval.expires < Date.now()) {
        reply('This button expired or has already been handled. Send /status to see the current plan.'); return;
      }
      const s = gateway.snapshot(approval.kind, approval.id);
      if (!s.awaiting || s.fingerprint !== approval.fingerprint) { approval.used = true; persist(); reply('The plan changed or has already been handled. Send /status to review it.'); return; }
      // Persist intent before executing. If a crash interrupts this window, the
      // same approval is never replayed automatically.
      approval.used = true; persist();
      if (match[1] === 'c') {
        if (approval.kind === 'runs') { approval.rejected = true; data.current = null; }
        else gateway.cancel(approval.kind, approval.id);
        for (const w of data.watches) if (w.id === approval.id) w.done = true;
        reply('Plan rejected. Send /new to start again.');
      } else {
        const id = await gateway.approve(approval.kind, approval.id, approval.fingerprint);
        watch(approval.kind, id, item.chatId);
        if (id !== approval.id) for (const w of data.watches) if (w.id === approval.id) w.done = true;
        reply('Plan approved. The agent is executing it.');
      }
      return;
    }
    const text = item.text.trim();
    const [raw, ...args] = text.split(/\s+/);
    const command = raw.split('@')[0].toLowerCase();
    if (['/start', '/help'].includes(command)) { reply(HELP); return; }
    if (command === '/status') {
      if (!data.current) { reply(`No active job. Agent: ${selection().agent || config.agent}. Access: ${config.access}.\n${HELP}`); return; }
      const s = gateway.snapshot(data.current.kind, data.current.id);
      const steps = s.target.steps;
      reply(`${s.awaiting ? 'Awaiting plan approval' : s.status}\n${s.goal}${steps ? `\nCompleted steps: ${steps.filter((x) => x.status === 'done').length}/${steps.length}` : ''}${s.error ? '\n' + s.error : ''}`);
      return;
    }
    if (command === '/cancel') {
      if (data.current) {
        gateway.cancelThread(data.current.kind, data.current.id);
        const s = gateway.snapshot(data.current.kind, data.current.id);
        for (const a of Object.values(data.approvals)) if (a.id === s.id) a.used = true;
        // Queued work must not restart after cancellation of the active round.
        for (const queued of item.queued || []) { try { gateway.cancelQueued(queued); } catch {} }
        for (const x of data.inbox) if (x.queued && x.thread === s.thread) { try { gateway.cancelQueued(x.queued); } catch {} x.watched = true; }
        for (const w of data.watches) if (w.id === s.id && s.awaiting) w.done = true;
      }
      data.current = null; persist(); reply('Cancellation requested. Queued messages for this conversation were discarded.'); return;
    }
    if (['/new', '/agent', '/team'].includes(command)) {
      if (data.current) {
        const s = gateway.snapshot(data.current.kind, data.current.id);
        if (!END.includes(s.status) || s.awaiting) { reply('Wait for the job to finish or send /cancel first.'); return; }
      }
      if (command === '/agent') {
        if (!getAgent(args[0])) { reply('Available agents: ' + loadAgents().map((a) => a.id).join(', ')); return; }
        data.selection = { mode: 'single', agent: args[0], model: args[1] || '' };
      }
      if (command === '/team') {
        const ids = args.length ? args : config.workers?.length ? config.workers.map((w) => w.agent) : [config.agent];
        if (ids.length > 6 || ids.some((id) => !getAgent(id))) { reply('Select up to 6 valid agents: /team claude codex'); return; }
        data.selection = { mode: 'team', agent: ids[0], workers: ids.map((agent) => ({ agent })) };
      }
      data.current = null; persist(); reply(command === '/new' ? 'Started a new conversation.' : `Selected ${command === '/team' ? 'team' : 'agent'} ${selection().agent}. Send your goal.`); return;
    }
    if (command.startsWith('/')) { reply(HELP); return; }
    const from = `Telegram user ${config.ownerId}`;
    const requestId = `telegram:${data.botId}:${item.id}`;
    const previous = gateway.findRequest(requestId);
    if (previous) {
      if (previous.queued) { item.queued = previous.queued.id; item.thread = previous.queued.thread; persist(); }
      else watch(previous.kind, previous.id, item.chatId);
      reply('Goal received. Use /status or /cancel at any time.'); return;
    }
    const selected = selection();
    const kind = selected.mode === 'team' ? 'teams' : 'runs';
    if (data.current) {
      const s = gateway.snapshot(data.current.kind, data.current.id);
      if ((s.kind === 'teams' ? s.target.access : s.target.policy.access) !== config.access) { reply('Conversation access differs from the current settings. Send /new before delegating another task.'); return; }
      if (s.awaiting) { reply('Approve or reject the plan using the buttons below before continuing.'); return; }
      if (!END.includes(s.status)) {
        const queued = gateway.queue(s.kind, s.id, text, from, requestId);
        item.queued = queued.id; item.thread = s.thread; persist(); reply('Message queued.'); return;
      }
      if (!['done', 'partial'].includes(s.status)) { reply('The previous turn failed or was interrupted. Check it in the application, then send /new to start again.'); return; }
      const id = await gateway.reply(s.kind, s.id, text, from, requestId);
      watch(s.kind, id, item.chatId);
    } else {
      const id = await gateway.start(kind, { goal: text, agent: selected.agent, model: selected.model,
        lead: { agent: selected.agent, model: selected.model }, workers: selected.workers,
        access: config.access, rules: config.access === 'write' ? ['ask'] : [], memory: false,
        isolate: kind === 'runs' && config.access === 'write', maxParallel: 3 }, from, requestId);
      watch(kind, id, item.chatId);
    }
    reply('Goal received. Use /status or /cancel at any time.');
  }
  async function receive(updates) {
    for (const update of updates) {
      if (!Number.isSafeInteger(update.update_id) || update.update_id < data.offset) continue;
      const callback = update.callback_query;
      const message = callback?.message || update.message;
      const ownerId = String((callback?.from || message?.from)?.id || '');
      const chatId = String(message?.chat?.id || '');
      // No replies, task creation or persisted message bodies for strangers/groups.
      if (ownerId === config.ownerId && chatId === config.ownerId && message?.chat?.type === 'private' && !(callback?.from || message?.from)?.is_bot) {
        if (!data.inbox.some((x) => x.id === update.update_id)) {
          const text = typeof message.text === 'string' ? scrubSecrets(message.text) : '/help';
          data.inbox.push({ id: update.update_id, ownerId, chatId, text,
            callback: callback ? { id: callback.id, data: callback.data } : null, status: 'pending' });
        }
      }
      data.offset = Math.max(data.offset, update.update_id + 1);
      // Persist the accepted input BEFORE acknowledging it with the next offset.
      persist();
    }
  }
  async function tick() {
    if (!running || ticking) return;
    ticking = true;
    try {
      // A conversation may be deleted from the UI while Telegram is watching it.
      // Retire those references so one removed task cannot block other deliveries.
      let retired = false;
      if (data.current && gateway.isDeleted?.(data.current.kind, data.current.id)) { data.current = null; retired = true; }
      for (const w of data.watches) if (!w.done && gateway.isDeleted?.(w.kind, w.id)) { w.done = true; retired = true; }
      for (const a of Object.values(data.approvals)) if (!a.used && gateway.isDeleted?.(a.kind, a.id)) { a.used = true; retired = true; }
      if (retired) persist();
      for (const item of data.inbox.filter((x) => ['pending', 'processing'].includes(x.status))) {
        const interrupted = item.status === 'processing';
        item.status = 'processing'; persist();
        try {
          if (interrupted && item.callback) enqueue(`interrupted:${item.id}`, item.chatId, 'The application was interrupted while processing approval. Check /status. The action was not automatically retried.');
          else await processItem(item);
          item.status = 'done';
        } catch (e) { item.status = 'failed'; item.error = safeError(e); enqueue(`error:${item.id}`, item.chatId, 'Could not complete action: ' + item.error); }
        persist();
        if (item.callback) { try { await call('answerCallbackQuery', { callback_query_id: item.callback.id }); } catch {} }
      }
      for (const item of data.inbox.filter((x) => x.queued && !x.watched)) {
        const queued = gateway.followups().find((x) => x.id === item.queued);
        if (queued?.status === 'started') { watch(queued.kind, queued.result, item.chatId); item.watched = true; persist(); }
        if (queued?.status === 'failed') { enqueue(`queue-error:${item.id}`, item.chatId, 'Queued message was not applied: ' + queued.error); item.watched = true; persist(); }
      }
      for (const w of data.watches.filter((x) => !x.done)) {
        const s = gateway.snapshot(w.kind, w.id);
        if (s.kind === 'runs' && s.target.approvedRun) { watch(s.kind, s.target.approvedRun, w.chatId); w.done = true; persist(); continue; }
        if (s.awaiting) {
          let a = w.approval && data.approvals[w.approval];
          if (!a || a.used || a.expires < Date.now() || a.fingerprint !== s.fingerprint) {
            const nonce = randomBytes(16).toString('hex');
            a = { ownerId: config.ownerId, chatId: w.chatId, kind: w.kind, id: w.id, fingerprint: s.fingerprint, expires: Date.now() + 30 * 60_000, used: false };
            data.approvals[nonce] = a; w.approval = nonce; persist();
            const plan = s.kind === 'teams' ? `${s.plan}\n\nSteps to execute:\n${s.target.steps.map((x) => `${x.id}: ${x.title} (${x.access})${x.reused ? ' — keep previous result' : ''}`).join('\n')}` : s.plan;
            enqueue(`plan:${nonce}`, w.chatId, `Your approval is required before execution. Buttons expire after 30 minutes.\n\n${plan}`, { inline_keyboard: [[{ text: 'Approve plan', callback_data: `a:${nonce}` }, { text: 'Reject', callback_data: `c:${nonce}` }]] });
          }
          continue;
        }
        if (END.includes(s.status)) {
          enqueue(`result:${w.kind}:${w.id}`, w.chatId, `${s.status === 'done' ? 'Completed' : s.status}\n\n${s.output || s.error || 'No output available. Check the application for details.'}`);
          w.done = true; persist();
        } else if (s.status !== w.notice) {
          enqueue(`progress:${w.kind}:${w.id}:${s.status}`, w.chatId, `${s.status === 'planning' ? 'Lead is planning' : s.status === 'synthesizing' ? 'Lead is synthesizing results' : 'Agent is working'}: ${s.goal}`);
          w.notice = s.status; persist();
        }
      }
      for (const item of data.outbox.filter((x) => x.status === 'pending')) {
        if ((item.nextAt || 0) > Date.now() || nextDelivery > Date.now()) break;
        try {
          await call('sendMessage', { chat_id: item.chatId, text: item.text, reply_markup: item.buttons, protect_content: true });
          item.status = 'sent'; item.sentAt = new Date().toISOString(); error = ''; persist();
          nextDelivery = Date.now() + deliveryIntervalMs;
        } catch (e) {
          item.attempts++; item.error = safeError(e); error = item.error;
          if (e.code >= 400 && e.code < 500 && ![429, 408].includes(e.code)) item.status = 'failed';
          else item.nextAt = Date.now() + Math.max(Number(e.retryAfter || 0) * 1000, Math.min(60_000, 1000 * 2 ** Math.min(item.attempts, 6)));
          persist(); break;
        }
      }
      // Keep durable input/delivery history bounded, retaining all unfinished work.
      if (data.inbox.length > 700 || data.outbox.length > 1200) {
        data.inbox = data.inbox.filter((x) => ['pending', 'processing'].includes(x.status) || x.queued && !x.watched).concat(data.inbox.filter((x) => !['pending', 'processing'].includes(x.status) && !(x.queued && !x.watched)).slice(-500));
        data.outbox = data.outbox.filter((x) => x.status !== 'sent').concat(data.outbox.filter((x) => x.status === 'sent').slice(-800));
        data.watches = data.watches.filter((x) => !x.done).concat(data.watches.filter((x) => x.done).slice(-100));
        for (const [key, a] of Object.entries(data.approvals)) if (a.expires < Date.now()) delete data.approvals[key];
        persist();
      }
    } catch (e) { error = safeError(e); }
    finally { ticking = false; }
  }
  async function poll() {
    if (!running || polling || nextPoll > Date.now()) return;
    polling = true;
    controller = new AbortController();
    const timeout = setTimeout(() => controller?.abort(), 35_000);
    try {
      const updates = await call('getUpdates', { offset: data.offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, controller.signal);
      if (running) { await receive(updates); await tick(); }
      nextPoll = Date.now() + 100;
    } catch (e) {
      if (running) {
        error = safeError(e); nextPoll = Date.now() + Math.max(3000, Number(e.retryAfter || 0) * 1000);
        if ([401, 409].includes(e.code)) { running = false; clearInterval(timer); lease?.release(); lease = null; }
      }
    } finally { clearTimeout(timeout); polling = false; }
  }
  async function stop() {
    running = false; controller?.abort(); if (timer) clearInterval(timer);
    await pollPromise?.catch(() => {});
    while (ticking) await new Promise((resolve) => setTimeout(resolve, 20));
    lease?.release(); lease = null;
  }
  async function configure(input) {
    const ownerId = cleanId(input.ownerId ?? config.ownerId);
    if (!ownerId) throw new Error('Enter your own numeric Telegram user ID');
    const agent = input.agent ?? config.agent;
    if (!getAgent(agent)) throw new Error('Select a valid agent');
    const access = input.access ?? config.access;
    if (!['read', 'write'].includes(access)) throw new Error('Telegram supports Read-only or file editing with approval');
    const workers = Array.isArray(input.workers) ? input.workers : config.workers || [];
    if (workers.length > 6 || workers.some((w) => !getAgent(w?.agent) || w.model && !cleanModel(w.model))) throw new Error('List worker is invalid');
    if (input.model && !cleanModel(input.model)) throw new Error('Invalid model name');
    if (input.token) {
      if (!/^\d{5,16}:[A-Za-z0-9_-]{25,}$/.test(input.token)) throw new Error('Invalid bot token format');
    }
    await stop();
    if (config.ownerId && config.ownerId !== ownerId) {
      if (data.current && !END.includes(gateway.snapshot(data.current.kind, data.current.id).status)) throw new Error('Stop the current job before changing the bot owner');
      data = { offset: 0, botId: '', inbox: [], outbox: [], approvals: {}, watches: [], current: null, selection: null }; persist();
    }
    if (input.token) { token = input.token; registerSecret(token); }
    config = { ownerId, agent, model: typeof input.model === 'string' ? input.model.trim() : config.model || '', access,
      workers: workers.map((w) => ({ agent: w.agent, model: w.model || '' })), enabled: input.enabled === true };
    data.selection = null; saveConfig(); persist();
    if (config.enabled) await start();
    return status();
  }
  async function start() {
    if (running) return status();
    token ||= process.env.AO_TELEGRAM_BOT_TOKEN || '';
    if (!token || !cleanId(config.ownerId)) { error = 'Enter the bot token and Telegram user ID to connect.'; return status(); }
    registerSecret(token);
    try {
      const me = await call('getMe');
      const hook = await call('getWebhookInfo');
      if (hook?.url) throw new Error('The bot has a webhook in another application. Remove it before enabling long polling.');
      lease = acquireLease(path.join(HOME_DIR, 'telegram', `bot-${me.id}.lock`), 'Bot Telegram');
      if (data.botId && data.botId !== String(me.id)) data = { offset: 0, botId: '', inbox: [], outbox: [], approvals: {}, watches: [], current: null, selection: null };
      data.botId = String(me.id); persist(); bot = me; error = ''; running = true; nextPoll = 0;
      if (pollingEnabled) {
        timer = setInterval(() => { if (!polling) pollPromise = poll(); tick().catch(() => {}); }, 1000); timer.unref();
        pollPromise = poll();
      }
    } catch (e) { error = safeError(e); running = false; lease?.release(); lease = null; }
    return status();
  }
  async function discover(inputToken) {
    if (running) throw new Error('The bot is connected. Disconnect it before looking up a user ID.');
    if (inputToken) {
      if (!/^\d{5,16}:[A-Za-z0-9_-]{25,}$/.test(inputToken)) throw new Error('Invalid bot token format');
      token = inputToken; registerSecret(token);
    }
    token ||= process.env.AO_TELEGRAM_BOT_TOKEN || '';
    if (!token) throw new Error('Enter the bot token first');
    const me = await call('getMe');
    const hook = await call('getWebhookInfo');
    if (hook?.url) throw new Error('The bot has a webhook in another application. Remove it first.');
    const discoveryLease = acquireLease(path.join(HOME_DIR, 'telegram', `bot-${me.id}.lock`), 'Bot Telegram');
    try {
      const updates = await call('getUpdates', { timeout: 0, allowed_updates: ['message', 'callback_query'] });
      const candidates = new Map();
      for (const u of updates) {
        const m = u.message, id = cleanId(m?.from?.id);
        if (id && !m.from.is_bot && m.chat?.type === 'private' && String(m.chat.id) === id) candidates.set(id, { id, name: String(m.from.first_name || m.from.username || id) });
      }
      return { bot: me.username, candidates: [...candidates.values()] };
    } finally { discoveryLease.release(); }
  }
  // Serialise connect/configure/disconnect, including the network awaits. Two
  // browser requests cannot change the token while another poll is in flight.
  let lifecycle = Promise.resolve();
  const serial = (work) => (...args) => {
    const result = lifecycle.then(() => work(...args));
    lifecycle = result.catch(() => {}); return result;
  };
  const connect = serial(start);
  if (autoStart && config.enabled) connect().catch((e) => { error = safeError(e); });
  return { status, configure: serial(configure), start: connect, stop: serial(stop), tick, receive, discover: serial(discover),
    disconnect: serial(async () => { config.enabled = false; saveConfig(); await stop(); return status(); }),
  };
}
