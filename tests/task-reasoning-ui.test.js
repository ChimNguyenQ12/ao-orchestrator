import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

const browser = [process.env.AO_TEST_BROWSER, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(p => p && fs.existsSync(p));

for (const width of [1600, 600]) test(`Start task selects native model reasoning and submits independent member levels at ${width}px`, { skip: !browser, timeout: 30_000 }, async () => {
  const source = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  const startup = source.lastIndexOf('route(); showPane();');
  assert.ok(startup > 0);
  let page = source.slice(0, startup).replace(/<script src="[^"]+"><\/script>/g, '');
  page += '\n' + fs.readFileSync(new URL('../ui/workspace.js', import.meta.url), 'utf8') + '\n' + `
    const catalogs = {
      codex: { defaultModel: 'wide', configuredReasoningEffort: 'high', models: [
        { id: 'wide', name: 'Wide', defaultReasoningEffort: 'medium', reasoningEfforts: ['low','medium','high','xhigh','max','ultra'].map(id => ({id})) },
        { id: 'narrow', name: 'Narrow', reasoningEfforts: [{id:'low'}] }, { id:'no-levels', name:'No levels', reasoningEfforts:[] } ] },
      claude: { defaultModel: 'claude-native', models: [{id:'claude-native',name:'Claude Native',reasoningEfforts:['low','medium','high','max'].map(id=>({id}))}] }
    };
    const deferred = {}, calls = [], requested = [], remembered = [];
    let delayCatalogs = true, failCatalog = false;
    const startedAt = new Date().toISOString();
    state.agents = ['codex','claude','gemini'].map(id => ({ id, name:id, model:id==='codex'?'wide':id==='claude'?'claude-native':'gemini-native', models:[], policy:{}, status:{installed:true,auth:'yes'} }));
    api = async (p, method, body) => {
      if (p.startsWith('agents/')) {
        const id = p.split('/')[1]; requested.push(id);
        if (failCatalog) throw new Error('Fixture model metadata unavailable');
        return delayCatalogs ? new Promise(resolve=>deferred[id]=resolve) : catalogs[id];
      }
      if (method === 'POST') { calls.push({p,body:structuredClone(body)}); return {id: p==='teams'?'team-fixture':'run-fixture'}; }
      if (p.endsWith('/commands')) return {groups:[]};
      if (p.endsWith('/activity')) return {events:[],runs:[]};
      if (p.endsWith('/conversation')) return {turns:[]};
      if (p.startsWith('teams/')) return {id:'team-fixture',goal:'Fixture team',title:'Fixture team',status:'done',startedAt,endedAt:startedAt,steps:[],workers:[],lead:{agentName:'Fixture'},conversation:[]};
      if (p.startsWith('runs/')) return {meta:{id:'run-fixture',goal:'Fixture single',status:'done',startedAt,endedAt:startedAt,policy:{ranAs:'read'}},output:'Fixture answer',activity:[]};
      return {};
    };
    refresh = async () => {};
    rememberSettings = async settings => remembered.push(structuredClone(settings));
    (async () => {
      try {
        $('v-tasks').classList.add('on'); renderRuns(); showPane();
        const verifySafetyDefaults = () => {
          if (task.access !== 'read') throw new Error('New task does not start Read-only');
          for (const id of ['askCmd','runbook']) {
            const checkbox=$('fRules').querySelector('.task-safety [data-rule="'+id+'"]');
            if (!checkbox?.checked || !checkbox.closest('label').classList.contains('on') || checkbox.closest('details')) throw new Error('Default safety setting is not enabled and visible: '+id);
            if ($('fRules').querySelectorAll('[data-rule="'+id+'"]').length!==1) throw new Error('Safety setting is duplicated inside Advanced rules');
          }
        };
        verifySafetyDefaults();
        $('fRules').querySelector('[data-rule="askCmd"]').click();
        $('fRules').querySelector('[data-rule="runbook"]').click();
        useAccess('full'); renderTaskPolicy();
        if (task.rules.includes('askCmd') || task.rules.includes('runbook')) throw new Error('Changing access overrode explicit safety opt-outs');
        resetCompose(); verifySafetyDefaults();
        $('fMode').querySelector('[data-mode="team"]').click(); verifySafetyDefaults();
        state.agents[0].policy.access='full'; $('fMode').querySelector('[data-mode="single"]').click(); renderTaskPolicy();
        if (formSettings().access!=='read') throw new Error('Agent default silently raised a new task access');
        state.agents[0].policy={};
        applySettings({mode:'single',agent:'codex',model:'wide',reasoningEffort:'ultra',lead:{agent:'claude',model:'claude-native',reasoningEffort:'max'},workers:[{agent:'codex',model:'wide',reasoningEffort:'low'},{agent:'claude',model:'claude-native',reasoningEffort:'medium'}]});
        if ($('fEffort').value !== 'ultra') throw new Error('Loading metadata discarded a saved selection');
        if (requested.filter(id=>id==='codex').length!==1 || requested.filter(id=>id==='claude').length!==1) throw new Error('Member controls duplicate metadata requests');
        const pending = [...taskModelRequests.values()];
        delayCatalogs = false; deferred.codex(catalogs.codex); deferred.claude(catalogs.claude); await Promise.all(pending);
        if ($('fEffort').disabled || $('fEffort').value!=='ultra') throw new Error('Supported saved effort did not load');
        const pickModel = (input, value) => {
          const picker = input.parentElement.querySelector('select[data-model-pick]');
          if (!picker || input.hasAttribute('list')) throw new Error('Model field still uses filtered datalist suggestions');
          picker.dispatchEvent(new Event('focus'));
          if (!picker.querySelector('option[value="wide"]') || !picker.querySelector('option[value="narrow"]')) throw new Error('Selected model hides other dropdown choices');
          picker.value = value; picker.dispatchEvent(new Event('change', {bubbles:true}));
          if (input.value !== value) throw new Error('Model dropdown did not update the submitted input');
          // CSS pixels: the page zoom shrinks getBoundingClientRect() on screen.
          const bounds = { width: picker.offsetWidth, height: picker.offsetHeight };
          if (input.getClientRects().length && (bounds.width < 30 || bounds.height < 20)) throw new Error('Model dropdown has no usable click target');
        };
        pickModel($('fModel'), 'narrow'); pickModel($('fModel'), 'wide');
        const workerModel = $('tWorkers').querySelector('[data-wm="0"]');
        pickModel(workerModel, 'narrow'); pickModel(workerModel, 'wide');
        if (workers[0].model !== 'wide') throw new Error('Worker model dropdown did not save its selection');
        $('fModel').value = 'custom-model'; $('fModel').dispatchEvent(new Event('input',{bubbles:true}));
        pickModel($('fModel'), 'wide');
        $('fEffort').value='ultra';
        if (!$('fEffort').querySelector('[value="low"]').textContent.includes('Light')) throw new Error('Low/Light label is missing');
        if (!$('fEffort').querySelector('[value=""]').textContent.includes('High') || !$('fEffortNote').textContent.includes('Medium')) throw new Error('CLI and model defaults are not explained');
        $('fModel').value='narrow'; $('fModel').dispatchEvent(new Event('input',{bubbles:true}));
        if ($('fEffort').value!=='' || $('fEffort').querySelector('[value="ultra"]')) throw new Error('Unsupported effort survived a model change');
        $('fModel').value='no-levels'; $('fModel').dispatchEvent(new Event('input',{bubbles:true}));
        if (!$('fEffort').disabled || $('fEffort').options.length!==1) throw new Error('Model with no levels shows invented choices');
        $('fAgent').value='gemini'; $('fAgent').dispatchEvent(new Event('change',{bubbles:true}));
        if (!$('fEffort').disabled || $('fEffort').value!=='') throw new Error('Unsupported CLI keeps an effort override');
        $('fAgent').value='claude'; $('fAgent').dispatchEvent(new Event('change',{bubbles:true}));
        if ($('fEffort').disabled || $('fEffort').querySelector('[value="ultra"]') || !$('fEffort').querySelector('[value="max"]')) throw new Error('Claude is not using its own native capabilities');
        $('fAgent').value='codex'; $('fAgent').dispatchEvent(new Event('change',{bubbles:true})); $('fModel').value='wide'; renderTaskReasoning(); $('fEffort').value='high';
        failCatalog=true; await $('taskModelsRefresh').onclick();
        if ($('fEffort').value!=='high' || !$('fEffortNote').textContent.includes('Could not load')) throw new Error('Failed metadata refresh lost the saved effort');
        failCatalog=false; await $('taskModelsRefresh').onclick();
        if ($('fEffort').disabled || $('fEffort').value!=='high') throw new Error('Retry did not restore valid levels');
        $('fGoal').value='Fixture single task'; await $('btnRun').onclick();
        if (calls.find(c=>c.p==='runs')?.body.reasoningEffort!=='high' || remembered[0]?.reasoningEffort!=='high') throw new Error('Single task did not submit and remember reasoning');
        sel=null; showPane(); $('fMode').querySelector('[data-mode="team"]').click();
        $('tLeadEffort').value='max';
        const worker=$('tWorkers').querySelector('[data-we="0"]'); worker.value='ultra'; worker.dispatchEvent(new Event('change',{bubbles:true}));
        $('fGoal').value='Fixture team task'; await $('btnRun').onclick();
        const body=calls.find(c=>c.p==='teams')?.body;
        if (body?.lead.reasoningEffort!=='max' || body.workers[0].reasoningEffort!=='ultra' || body.workers[1].reasoningEffort!=='medium') throw new Error('Lead and worker levels were not submitted independently');
        if (requested.includes('gemini')) throw new Error('Unsupported provider was queried for native effort levels');
        document.body.append(Object.assign(document.createElement('pre'),{id:'reasoning-test-result',textContent:'ok'}));
      } catch(error) { document.body.append(Object.assign(document.createElement('pre'),{id:'reasoning-test-result',textContent:error.stack})); }
    })();
  </script></body></html>`;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-task-reasoning-ui-'));
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(page); });
  let child;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    child = spawn(browser, ['--headless','--no-sandbox','--disable-gpu','--in-process-gpu','--disable-background-networking','--no-first-run','--no-default-browser-check','--window-size='+width+',1100','--user-data-dir='+temp,'--dump-dom','--virtual-time-budget=2000','http://127.0.0.1:'+server.address().port], {windowsHide:true});
    let stdout='', stderr=''; child.stdout.on('data', c=>stdout+=c); child.stderr.on('data',c=>stderr+=c);
    const timer = setTimeout(()=>child.kill(),20000);
    try { await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);}); } finally {clearTimeout(timer);}
    const result=stdout.match(/<pre id="reasoning-test-result">([\s\S]*?)<\/pre>/)?.[1];
    assert.equal(result,'ok', result || stderr.slice(-800));
  } finally {
    child?.kill(); server.close();
    assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith('ao-task-reasoning-ui-'));
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});
