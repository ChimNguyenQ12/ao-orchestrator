import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

const browser = [process.env.AO_TEST_BROWSER,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(p=>p&&fs.existsSync(p));
for (const [width,height] of [[1600,1100],[1080,850],[800,1100],[600,1100]]) test(`Studio tabs, task history and Setup share the workspace at ${width}×${height}px`, {skip:!browser,timeout:30000}, async()=>{
  const source = fs.readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
  let page = source.slice(0,source.lastIndexOf('route(); showPane();')).replace('</head>','<style>#studio-result{display:none}</style></head>');
  page += `
    async function pollApprovals() {}
    const pause=()=>new Promise(r=>setTimeout(r,30));
    const verify=(ok,text)=>{if(!ok)throw Error(text)};
    const startedAt=new Date().toISOString();
    const directoryOverlaps=[{runId:'another-run',title:'Another task <writer>',directory:'C:/fixtures/shared'}];
    const teamFixture={id:'team-one',title:'Improve workspace',goal:'Improve workspace',status:'running',startedAt,access:'write',lockWorkspace:true,maxParallel:2,lead:{agentName:'Fixture'},workers:[{agentName:'Fixture'}],steps:[{id:'s1',title:'Check API',worker:0,status:'running',access:'write',runId:'worker-one',dependsOn:[],directoryOverlaps}],conversation:[],followups:[]};
    const runFixture={meta:{id:'run-one',title:'Review UI',goal:'Review UI',status:'done',startedAt,endedAt:startedAt,agentName:'Fixture',policy:{access:'write',ranAs:'write'},directoryOverlaps},output:'Verified output',log:'',activity:[],followups:[]};
    const records=[{key:'team:team-one',kind:'team',title:'A long task title describing a remote desktop application and its features. '.repeat(12)+'<img src=x onerror=alert(1)>',lastAt:startedAt,runs:2,updatedAt:startedAt},{key:'run:run-one',kind:'run',title:'Review UI',lastAt:startedAt,runs:1}];
    const longSummary={overview:'Fixture overview',position:'',tasks:[],unfinished:[],bugs:[],vulnerabilities:[],decisions:[],files:[],next_steps:[],notes:Array.from({length:80},(_,i)=>'Detailed summary note '+(i+1))};
    let sessionConfig={auto:true,inject:true,agent:'',model:'original-model',git:{url:'',branch:'main',autoPush:false}};
    let remoteStatus={enabled:false,endpoint:'https://fixture.invalid/api/store',file:'ao-session.json',intervalSec:10,hasCredentials:false,busy:false,error:'',lastSyncAt:''};
    let sessionStorageLocation={shared:'',dir:'C:/fixtures/project/.ao/runs'}, sessionRuns=3;
    const checkFolderWarning=()=>{
      const warning=document.querySelector('#detail .folder-warning');
      verify(warning?.querySelector('code')?.textContent===directoryOverlaps[0].directory,'Missing overlapping folder');
      verify(warning.textContent.includes(directoryOverlaps[0].title),'Missing other writer');
    };
    const calls=[];
    api=async(p,method='GET',body)=>{
      calls.push({p,method,body});
      if(p.startsWith('export?'))return {format:'agent-orchestrator-session',project:'fixture',runs:[{meta:{id:'worker-one',team:'team-one',goal:'Worker'}}],teams:[{id:'team-one',goal:'Fixture team'}]};
      if(p==='session/config'&&method==='POST'){sessionConfig=structuredClone(body);return {};}
      if(p==='session/push'&&method==='POST')return {runs:3,teams:1,merged:{added:0,teams:0,updated:2,updatedTeams:1}};
      if(p==='session/pull'&&method==='POST')return {added:0,teams:0,updated:3,updatedTeams:2,record:true};
      if(p==='session/remote/config'&&method==='POST'){
        const {masterKey,password,forgetCredentials,...config}=body;
        remoteStatus={...remoteStatus,...config,hasCredentials:forgetCredentials?false:!!(masterKey&&password)||remoteStatus.hasCredentials};
        return {...remoteStatus};
      }
      if(p==='session/remote/sync'&&method==='POST'){remoteStatus={...remoteStatus,lastSyncAt:startedAt};return {...remoteStatus};}
      if(p==='session/remote')return {...remoteStatus};
      if(p==='import'&&method==='POST'){
        if(typeof body!=='string'||!body.trim().startsWith('{'))throw Error('Import a session .json file. Markdown reports cannot restore sessions.');
        return {added:2,updated:4,skipped:3,teams:1,updatedTeams:2,mode:'merge'};
      }
      if(p==='config'&&method==='POST'){
        sessionStorageLocation={shared:body.sessionsDir,dir:body.sessionsDir+'/runs'};
        return {sessionsDir:body.sessionsDir,moved:2};
      }
      if(p==='session'||p.startsWith('session?')){
        const entry=records.find(item=>p.includes(encodeURIComponent(item.key)));
        return {tasks:records,selected:entry?{...entry,summary:entry.updatedAt?longSummary:null}:null,pending:0,runs:sessionRuns,config:sessionConfig,sync:{},file:'C:/fixtures/project/.ao/SESSION.md'};
      }
      if(p==='state')return {...state,sessions:sessionStorageLocation};
      if(p==='ssh')return {hosts:[],vault:{backend:'local'}};
      if(p==='secrets')return {config:{}};
      if(p.endsWith('/commands'))return {groups:[]};
      if(p.endsWith('/activity'))return {runs:[],events:[]};
      if(p.endsWith('/conversation'))return {turns:[]};
      if(p.startsWith('teams/'))return teamFixture;
      if(p.startsWith('runs/'))return runFixture;
      return {tasks:[],pending:[]};
    };
    ensureTerminalAssets=async()=>{}; getSshWorkspace=()=>({load:async()=>{},ensureLocal:async()=>{},setSpace:()=>{}});
    state.cwd='C:/Users/dev/projects/agent-orchestrator';
    state.sessions=sessionStorageLocation;
    (async()=>{const result=[];try{
      curView='tasks';document.getElementById('v-tasks').classList.add('on');
      syncStudio();$('fGoal').value='Keep this unsent goal';
      const sidebar=$('studioSidebar'), tabList=$('studioTabs'), toggle=$('studioExplorerToggle'), compact=${width}<=700;
      const nav=document.querySelector('body > nav'), editor=document.querySelector('body > main'), historyList=$('studioTaskList');
      const revealSidebar=()=>{if(sidebar.hidden)toggle.click();};
      verify(nav.contains(sidebar)&&sidebar.contains(tabList)&&sidebar.contains(historyList),'Open tabs and task history should share the left navigation column');
      verify(tabList.getAttribute('aria-orientation')==='vertical','Open tabs should be vertical');
      const sshLink=nav.querySelector('[data-nav="ssh"]'), setup=$('btnSetup');
      verify((sshLink.compareDocumentPosition(sidebar)&Node.DOCUMENT_POSITION_FOLLOWING)&&(sidebar.compareDocumentPosition(setup)&Node.DOCUMENT_POSITION_FOLLOWING),'Tabs and task history should sit between the workspace links and Setup');
      verify([...nav.querySelectorAll('[data-nav]')].map(a=>a.dataset.nav).join()==='tasks,ssh,inventory,artifacts','Setup pages still occupy the navigation sidebar');
      verify(!editor.contains(tabList)&&Math.abs(editor.getBoundingClientRect().top-(compact?nav:document.querySelector('.studio-titlebar')).getBoundingClientRect().bottom)<1,'A row still separates the editor from the upper chrome');
      verify(sidebar.hidden===compact,'The navigation content should start expanded on desktop and closed on narrow screens');
      const compose=$('compose');
      verify(compose.offsetWidth===Math.min(1280,compose.parentElement.clientWidth),'The new task form should use the wider center');
      const lock=$('fLockWorkspace');
      verify(lock&&lock.getBoundingClientRect().width>0&&!lock.checked,'The working folder lock should be visible and off by default');
      verify(lock.closest('.working-folder-choice').contains($('fWorkingFolder')),'The lock should be next to the working folder selector');
      revealSidebar();document.querySelector('[data-key="new"]').click();verify($('fGoal').value==='Keep this unsent goal','Clicking the active tab cleared its draft');
      await openSel('team:team-one');
      checkFolderWarning();
      setup.click();
      const setupDialog=$('studioSetup'), setupPages=setupDialog.querySelectorAll('.setup-pages > .view');
      verify(setupDialog.matches(':modal')&&setupPages.length===8&&setupDialog.querySelector('.view.on').id==='v-agents','Setup did not open with the configuration pages in a modal');
      verify(sel==='team:team-one'&&curView==='tasks'&&$('v-tasks').classList.contains('on'),'Opening Setup changed the task workspace');
      setupDialog.querySelector('[data-setup="session"]').click();
      await pause();
      const sessions=$('v-session'), summary=$('seBody'), settings=$('sessionSettings'), picker=$('seTasks'), save=$('sSave');
      verify(sessions.classList.contains('on')&&sessions.contains(settings)&&!$('dlgSess'),'Session settings should be visible directly in Setup');
      const downloadedTasks=[], anchorClick=HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click=function(){downloadedTasks.push(this.download);};
      await $('seRecordActions').onclick({target:$('seRecordActions').querySelector('[data-export-task="team:team-one"]')});
      HTMLAnchorElement.prototype.click=anchorClick;
      verify(downloadedTasks.join()==='ao-session-fixture-team-team-one.json'&&setupDialog.open,'Sessions did not export only the selected task');
      verify($('ssModel').value==='original-model'&&save.disabled,'Inline form did not load existing settings');
      const sessionTitle=sessions.querySelector('.session-heading h1'), sessionTip=sessionTitle.querySelector('.tip');
      const titleBounds=sessionTitle.getBoundingClientRect(), tipBounds=sessionTip?.getBoundingClientRect();
      verify(tipBounds&&tipBounds.top>=titleBounds.top&&tipBounds.bottom<=titleBounds.bottom+1,'Session help icon dropped below its heading');
      showTip(sessionTip);
      const helpBounds=tipLayer.getBoundingClientRect(), dialogBounds=setupDialog.getBoundingClientRect();
      verify(helpBounds.left>=dialogBounds.left&&helpBounds.right<=dialogBounds.right&&helpBounds.top>=dialogBounds.top&&helpBounds.bottom<=dialogBounds.bottom,'Session tooltip escaped the Setup popup');
      hideTip(true);await pause();
      picker.click();
      const taskOptions=$('seTaskOptions'), menuBounds=taskOptions.getBoundingClientRect();
      verify(!taskOptions.hidden&&picker.getAttribute('aria-expanded')==='true','Task selector did not open its in-app list');
      verify(menuBounds.left>=dialogBounds.left&&menuBounds.right<=dialogBounds.right&&menuBounds.top>=dialogBounds.top&&menuBounds.bottom<=dialogBounds.bottom,'Long task names escaped the Setup popup');
      verify(taskOptions.scrollWidth<=taskOptions.clientWidth+1&&taskOptions.scrollHeight>taskOptions.clientHeight,'Long task titles must wrap and scroll inside the picker');
      verify(!taskOptions.querySelector('img')&&taskOptions.textContent.includes('<img'),'Task titles were rendered as HTML');
      taskOptions.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
      verify(taskOptions.hidden&&document.activeElement===picker&&setupDialog.open,'Escape should close the task list and keep Setup open');
      picker.click();
      taskOptions.querySelector('[data-sess-key="run:run-one"]').click();await pause();
      verify(picker.value==='run:run-one'&&taskOptions.hidden&&summary.textContent.includes('No summary for this task yet'),'Selecting a task did not load its record');
      picker.click();
      taskOptions.dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true,cancelable:true}));
      verify(document.activeElement.dataset.sessKey==='team:team-one','Task picker Home key did not reach the first task');
      document.activeElement.click();await pause();
      verify(picker.value==='team:team-one'&&taskOptions.hidden,'Task picker did not restore the selected task');
      for(const id of ['sImport','sExport','seMd','sSave']){
        const control=$(id).getBoundingClientRect();
        verify(control.width>0&&control.bottom<=setupDialog.getBoundingClientRect().bottom,'Session controls require scrolling past the task summary');
        verify(Boolean($(id).compareDocumentPosition(summary)&Node.DOCUMENT_POSITION_FOLLOWING),'Session controls should be before the summary');
      }
      verify($('sExport').textContent.includes('.json')&&$('sImport').textContent.includes('merge')&&$('seMd').textContent.includes('report'),'Session transfer and report formats are ambiguous');
      verify($('sFile').accept.includes('.json')&&!$('sFile').accept.includes('.md')&&$('sessionTransferHint').textContent.includes('keeps existing'),'Import does not explain its format and merge behavior');
      const importFile=async(name,text)=>{
        const transfer=new DataTransfer();transfer.items.add(new File([text],name));$('sFile').files=transfer.files;
        await $('sFile').onchange();
        verify(!$('sFile').value&&!$('sImport').disabled,'Import did not reset the file picker and controls');
      };
      await importFile('session.json','{"format":"fixture"}');
      verify(calls.some(c=>c.p==='import'&&c.body==='{"format":"fixture"}')&&$('toast').textContent.includes('Kept existing history')&&$('toast').textContent.includes('updated 4 runs and 2 teams'),'Import did not send the selected JSON file or explain new and updated history');
      await importFile('old-report.md','# Session record');
      verify($('toast').textContent.includes('Markdown reports cannot restore sessions'),'Markdown import did not explain how to choose the right export');
      verify(summary.clientHeight<=304&&summary.scrollHeight>summary.clientHeight*2&&getComputedStyle(summary).overflowY==='auto','Long session summaries should scroll in a bounded preview');
      summary.scrollTop=90;
      $('ssModel').value='edited-model';
      $('ssModel').dispatchEvent(new Event('input',{bubbles:true}));
      sessionRuns++;
      await loadSession();
      verify(summary.scrollTop===90&&$('ssModel').value==='edited-model'&&!save.disabled,'Refreshing Sessions lost the summary position or a draft setting');
      picker.value='run:run-one';
      picker.dispatchEvent(new Event('change',{bubbles:true}));
      await pause();
      verify(summary.scrollTop===0&&summary.textContent.includes('No summary for this task yet')&&$('seRecordActions').querySelector('[data-sess-update="run:run-one"]'),'Switching records should show that record and its actions');
      verify($('seRecordActions').querySelector('[data-export-task="run:run-one"]'),'Tasks without a summary must still be exportable');
      $('sDir').value='C:/fixtures/shared-sessions';
      $('sDir').dispatchEvent(new Event('input',{bubbles:true}));
      await settings.onsubmit({preventDefault(){}});
      verify(setupDialog.open&&sessions.classList.contains('on')&&sessionConfig.model==='edited-model'&&sessionStorageLocation.shared==='C:/fixtures/shared-sessions'&&save.disabled,'Saving inline settings should keep Sessions open and persist both types of settings');
      const remoteForm=$('sessionRemoteSettings'),remoteDetails=$('sessionRemoteDetails');
      verify(sessions.contains(remoteForm)&&!remoteDetails.open&&!$('ssRemoteEnabled').checked,'Optional periodic sync should start off and collapsed');
      verify(['ssRemoteMasterKey','ssRemotePassword'].every(id=>$(id).type==='password'&&$(id).autocomplete==='new-password'&&!$(id).value),'Remote sync credentials must be masked and initially empty');
      remoteDetails.open=true;
      $('ssRemoteEnabled').checked=true;$('ssRemoteMasterKey').value='fixture-key';$('ssRemotePassword').value='fixture-password';
      remoteForm.dispatchEvent(new Event('input',{bubbles:true}));
      verify(!$('sessionRemoteSave').disabled&&$('sessionRemoteSync').disabled,'Remote sync must wait for unsaved credentials');
      await remoteForm.onsubmit({preventDefault(){}});
      verify(remoteStatus.enabled&&remoteStatus.hasCredentials&&!$('ssRemoteMasterKey').value&&!$('ssRemotePassword').value&&!$('sessionRemoteSync').disabled,'Saving optional sync did not clear its credential inputs and enable Sync now');
      $('ssRemoteFile').value='unsaved.json';remoteForm.dispatchEvent(new Event('input',{bubbles:true}));
      remoteStatus.error='<img src=x onerror=alert(1)> sync failed';await loadSessionRemote(true);
      verify($('ssRemoteFile').value==='unsaved.json'&&$('sessionRemoteError').textContent.includes('<img')&&!remoteForm.querySelector('img'),'Polling lost an unsaved remote setting or rendered an error as HTML');
      $('ssRemoteFile').value=remoteStatus.file;remoteStatus.error='';await loadSessionRemote(true);
      await $('sessionRemoteSync').onclick();
      verify(calls.some(c=>c.p==='session/remote/sync'&&c.method==='POST')&&$('sessionRemoteStatus').textContent.includes('Last sync:'),'Sync now did not update the visible remote status');
      await $('sessionRemoteForget').onclick();
      verify(!remoteStatus.enabled&&!remoteStatus.hasCredentials&&$('sessionRemoteSync').disabled,'Disabling sync did not forget credentials or stop Sync now');
      remoteDetails.open=false;
      sessionConfig.git.url='git@fixture.invalid:history.git';await loadSession();
      await $('sePush').onclick();
      verify($('toast').textContent.includes('updated 2 runs and 1 teams'),'Git push did not report updated existing history');
      await $('sePull').onclick();
      verify($('toast').textContent.includes('updated 3 runs and 2 teams'),'Git pull did not report updated existing history');
      sessionConfig.git.url='';await loadSession();
      setupDialog.querySelector('[data-setup="credentials"]').click();
      await pause();
      verify(setupDialog.querySelector('.view.on').id==='v-credentials'&&setupDialog.contains($('crList')),'Setup sections do not switch in the modal');
      $('closeSetup').click();verify(!setupDialog.open&&sel==='team:team-one','Closing Setup lost the open task');
      verify(document.querySelector('[data-workspace-locked]')?.textContent==='Working folder locked','The running team should show its workspace lock');
      verify(!!studioShell,'Studio shell did not load');
      verify(getComputedStyle(document.querySelector('.studio-titlebar')).display==='flex','Title bar is hidden');
      verify(!document.getElementById('studioProject'),'The centered project name should be removed');
      const themePicker=$('themeSelect');
      verify(themePicker&&themePicker.getBoundingClientRect().width>0,'Theme picker is not visible');
      for(const [theme,background,scheme] of [['sandstone','rgb(252, 250, 246)','light'],['midnight','rgb(27, 36, 50)','dark'],['aubergine','rgb(40, 37, 48)','dark'],['porcelain','rgb(1, 22, 39)','dark']]){
        themePicker.value=theme;themePicker.dispatchEvent(new Event('change',{bubbles:true}));
        verify(document.documentElement.dataset.theme===theme&&localStorage.getItem('ao-theme')===theme,'Theme choice was not applied and saved');
        verify(getComputedStyle(document.body).backgroundColor===background,'Theme background did not change: '+theme);
        verify(getComputedStyle(document.documentElement).colorScheme===scheme,'Native controls have the wrong color scheme: '+theme);
      }
      verify(themePicker.selectedOptions[0].text==='Night Owl','Saved Porcelain choice did not display Night Owl');
      revealSidebar();
      const selectedTab=tabList.querySelector('[data-key="task:team:team-one"][aria-selected="true"]'), newTab=tabList.querySelector('[data-key="new"]');
      verify(selectedTab&&selectedTab.getBoundingClientRect().top>=newTab.getBoundingClientRect().bottom,'Tabs are not stacked vertically');
      selectedTab.focus();selectedTab.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}));
      verify(document.activeElement===newTab&&sel==='team:team-one','Up arrow did not move tab focus');
      const divider=$('studioExplorerDivider');
      if(compact){
        verify(getComputedStyle(sidebar).position==='fixed'&&getComputedStyle(divider).display==='none','Compact navigation should overlay the editor without a resize divider');
      }else{
        const navBox=nav.getBoundingClientRect(), sidebarBox=sidebar.getBoundingClientRect(), dividerBox=divider.getBoundingClientRect();
        verify(sidebarBox.left>=navBox.left-1&&sidebarBox.right<=navBox.right+1,'The tab panel should fit within the navigation column');
        verify(Math.abs(dividerBox.left-navBox.right)<1&&Math.abs(editor.getBoundingClientRect().left-dividerBox.right)<1,'Only the resize divider should separate navigation and the editor');
        divider.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
        verify(nav.getBoundingClientRect().width>navBox.width&&sidebar.getBoundingClientRect().width>sidebarBox.width,'The divider should resize the entire navigation column with its tabs');
        verify(Number(localStorage.getItem('ao-studio-explorer'))>navBox.width,'The existing sidebar width preference should store the resize');
      }
      const editorWidth=editor.getBoundingClientRect().width, taskWidth=$('detail').offsetWidth;
      toggle.click();verify(sidebar.inert&&getComputedStyle(sidebar).display==='none','Sidebar did not collapse');
      // offsetWidth is in CSS pixels; getBoundingClientRect() includes the page zoom.
      if(!compact)verify(Math.abs(nav.offsetWidth-52)<1&&getComputedStyle(divider).display==='none','Collapsed navigation should leave a 52px icon rail');
      verify(compact?editor.getBoundingClientRect().width===editorWidth:editor.getBoundingClientRect().width>editorWidth,'Sidebar collapse did not give the editor the expected space');
      verify(compact?$('detail').offsetWidth===taskWidth:$('detail').offsetWidth>taskWidth,'Task content should follow the available workspace width');
      toggle.click();verify(!sidebar.inert&&getComputedStyle(sidebar).display!=='none','Sidebar did not reopen');
      verify(editor.inert===compact,'Only the compact drawer should shield the editor');
      if(!compact){
        const chevron=$('navToggle'), expandedWidth=nav.getBoundingClientRect().width;
        chevron.click();
        verify(sidebar.hidden&&toggle.getAttribute('aria-expanded')==='false','The navigation chevron should collapse the same sidebar');
        toggle.click();
        verify(!sidebar.hidden&&chevron.getAttribute('aria-expanded')==='true'&&Math.abs(nav.getBoundingClientRect().width-expandedWidth)<1,'Either control should restore the same sidebar and width');
      }
      if(compact){newTab.focus();newTab.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));verify(sidebar.hidden&&document.activeElement===toggle,'Escape did not dismiss the drawer and restore focus');}
      verify(!document.querySelector('[data-studio-resize="commands"]')&&!document.querySelector('.task-side'),'Team task has an extra commands column');
      await openSel('run-one');
      checkFolderWarning();
      verify(!document.querySelector('#detail .task-side')&&!document.querySelector('#detail [data-studio-resize="commands"]'),'Task details have an extra commands column');
      const detailPage=$('detail'), workspace=detailPage.parentElement;
      const main=detailPage.querySelector('.task-main').getBoundingClientRect(), reply=$('replyForm').getBoundingClientRect();
      verify(detailPage.offsetWidth===workspace.clientWidth,'Task details should fill the workspace');
      verify(Math.abs(main.left-reply.left)<1&&reply.width>=main.width-1,'The reply box should align with the widened task content');
      verify(!document.querySelector('nav a[data-nav="terminal"]'),'Terminal is still a separate nav item; it lives in SSH');
      revealSidebar();
      const tabsMode=$('studioTabsTitle'), historyMode=$('studioHistoryTitle'), scroller=$('studioSidebarScroll');
      verify(!tabList.hidden&&historyList.hidden,'Open tabs should be the initial sidebar list');
      historyMode.click();
      verify(tabList.hidden&&!historyList.hidden&&historyMode.getAttribute('aria-pressed')==='true','History did not replace the open tab list');
      document.querySelector('nav a[data-nav="ssh"]').click();await pause();verify(curView==='ssh','SSH view did not open');
      verify($('toast').style.display!=='block'||!$('toast').textContent.startsWith('Error:'),'Opening SSH showed an error toast');
      verify(document.querySelector('[data-key^="ssh:"][aria-selected="true"]'),'SSH has no active workspace tab');
      verify(historyList.hidden,'Task history should be hidden in SSH');
      revealSidebar();
      document.querySelector('[data-key="task:team:team-one"]').click();
      for(let i=0;i<40&&(!teamView||sel!=='team:team-one');i++)await pause();
      verify(curView==='tasks'&&sel==='team:team-one'&&teamView,'Workspace tab did not reopen the team');
      verify(!historyList.hidden&&sidebar.hidden===compact,'Tab navigation did not restore Tasks and dismiss the compact drawer');
      revealSidebar();tabsMode.click();
      const tabsBefore=studioShell.tabs.length;document.querySelector('[data-close-key="task:run-one"]').click();
      verify(studioShell.tabs.length===tabsBefore-1&&sel==='team:team-one','Closing another tab changed the active task');
      verify(!calls.some(c=>c.method==='DELETE'||c.p.includes('/cancel')),'Closing a UI tab stopped/deleted work');
      verify(JSON.parse(sessionStorage.getItem('ao-studio-tabs')).some(t=>t.key==='task:team:team-one'),'Workspace tabs were not remembered');
      document.querySelector('[data-key="new"]').click();await pause();verify($('fGoal').value==='Keep this unsent goal'&&!sel&&curView==='tasks','Returning to New task lost the draft');
      revealSidebar();
      document.querySelector('[data-key="task:team:team-one"]').click();await pause();
      verify(document.body.scrollWidth<=document.body.clientWidth+1,'Studio shell overflows horizontally');
      revealSidebar();
      for(let i=0;i<12;i++)studioShell.update({view:'tasks',selected:'extra-'+i,title:'Open task '+(i+1)});
      verify(getComputedStyle(tabList).overflowY==='visible'&&getComputedStyle(historyList).overflowY==='visible'&&getComputedStyle(scroller).overflowY==='auto','Sidebar lists should use one shared scroll region');
      const lastTab=tabList.querySelector('[aria-selected="true"]').getBoundingClientRect();
      verify(lastTab.bottom<=scroller.getBoundingClientRect().bottom+1,'The active tab should stay visible in the scroll area');
      historyMode.click();
      state.runs=Array.from({length:32},(_,i)=>({...runFixture.meta,id:'past-'+i,title:'Past task '+i,goal:'Past task '+i}));
      renderRuns();
      verify(historyList.scrollHeight===historyList.clientHeight&&scroller.scrollHeight>scroller.clientHeight,'Long history should scroll only in the shared sidebar region');
      const search=$('taskSearch');search.value='Past task 23';search.dispatchEvent(new Event('input',{bubbles:true}));
      verify($('runs').querySelectorAll('.run').length===1,'History search did not filter the shared list');
      if (search.value) { search.value=''; search.dispatchEvent(new Event('input',{bubbles:true})); }
      result.push('tabs, one sidebar scroll, task width, Setup modal, resize, persistence');
    }catch(e){result.push(e.stack)}document.body.append(Object.assign(document.createElement('pre'),{id:'studio-result',textContent:JSON.stringify(result)}));})();
  </script></body></html>`;
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'ao-studio-ui-'));
  const server=http.createServer((req,res)=>{
    const name=req.url.split('?')[0].replace('/assets/','');
    if(['studio.css','studio.js','workspace.js'].includes(name)){res.setHeader('content-type',name.endsWith('.css')?'text/css':'text/javascript');return res.end(fs.readFileSync(new URL('../ui/'+name,import.meta.url)));}
    res.setHeader('content-type','text/html; charset=utf-8');res.end(page);
  });
  let child;
  try{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    child=spawn(browser,['--headless','--no-sandbox','--disable-gpu','--in-process-gpu','--disable-background-networking','--no-first-run','--no-default-browser-check',
      ...(process.env.AO_TEST_SCREENSHOTS ? ['--screenshot='+path.resolve(process.env.AO_TEST_SCREENSHOTS,'studio-'+width+'.png')] : []),
      '--window-size='+width+','+height,'--user-data-dir='+temp,'--dump-dom','--virtual-time-budget=4000','http://127.0.0.1:'+server.address().port],{windowsHide:true});
    let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    const timer=setTimeout(()=>child.kill(),22000);try{await new Promise((r,j)=>{child.once('error',j);child.once('close',r)});}finally{clearTimeout(timer)}
    const result=stdout.match(/<pre id="studio-result">([\s\S]*?)<\/pre>/)?.[1];
    assert.ok(result,'No browser result: '+stderr.slice(-800));assert.deepEqual(JSON.parse(result),['tabs, one sidebar scroll, task width, Setup modal, resize, persistence']);
  }finally{child?.kill();server.close();assert.equal(path.dirname(temp),os.tmpdir());assert.ok(path.basename(temp).startsWith('ao-studio-ui-'));fs.rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
