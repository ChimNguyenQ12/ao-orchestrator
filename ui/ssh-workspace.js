/* global Terminal, FitAddon */
(function () {
  const $ = (id) => document.getElementById(id);
  const TERMINAL_FONT_SIZE = 18;
  const capacity = { single: 1, columns: 2, rows: 2, grid: 4, grid6: 6, grid8: 8 };
  // Growing order when more sessions open than the current layout shows.
  const growth = ['single', 'columns', 'grid', 'grid6', 'grid8'];
  const theme = { background:'#101012', foreground:'#d6e2f3', cursor:'#7eb6ff', cursorAccent:'#101012', selectionBackground:'#33527aaa',
    black:'#1e1e21', red:'#fb7185', green:'#6ee7b7', yellow:'#fcd34d', blue:'#7eb6ff', magenta:'#c4b5fd', cyan:'#67e8f9', white:'#d6e2f3',
    brightBlack:'#607590', brightRed:'#fda4af', brightGreen:'#a7f3d0', brightYellow:'#fde68a', brightBlue:'#bfdbfe', brightMagenta:'#ddd6fe', brightCyan:'#a5f3fc', brightWhite:'#ffffff' };
  // Login-phase detection: ssh's own prompts, before the remote shell has printed anything.
  const plain=(text)=>text.replace(/\x1b\[\d*(?:;\d*)?[Hf]/g,'\n').replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g,'').replace(/\r/g,'');
  const LOGIN_PROMPT=/(?:\S+@\S+'s password|\(\S+\) Password|^Password|Enter passphrase for key .*|Enter PIN for .*|Verification code|One-time password.*):$|\(yes\/no(?:\/\[fingerprint\])?\)\?$|Please type 'yes', 'no' or the fingerprint:$/i;
  const PRE_LOGIN_LINE=/^(?:|.*'s password:.*|\(\S+\) Password:.*|Password:.*|Permission denied.*|Warning: Permanently added.*|The authenticity of host.*|.*key fingerprint is.*|This key is not known.*|This host key is known.*|Are you sure you want to continue connecting.*|Please type 'yes'.*|Enter passphrase for key.*|Load key.*|Bad passphrase.*|Authenticated using.*partial success.*|Received disconnect.*|Disconnected from.*|Connection (?:closed|reset|timed out|refused).*|ssh: .*|kex_exchange_identification.*|\^C)$/i;
  // Local panes carry a synthetic target, so split, reconnect, Ctrl+T and "+" work the same as for SSH.
  const norm=(info)=>info.kind==='local'?{...info,target:{local:true,shell:info.shellId||'',host:'this computer',name:info.title}}:info;
  const isLocal=(s)=>s.info.kind==='local';
  const where=(s)=>isLocal(s)?'this computer':s.info.target.host;
  const hostLabel=(h)=>h.label||h.saved?.label||h.name||h.host;
  const hostTarget=(h)=>({name:h.name||'',host:h.host,user:h.user||'',port:h.port||'',label:hostLabel(h)});
  // html { zoom } scales CSS pixels; positions measured on screen are divided by it before use in a style.
  const zoom=()=>window.AOPageZoom?.()||1;
  const termFont=(size)=>Math.round(size*zoom()*10)/10;
  const groupText=(g)=>String(g||'').split('/').filter(Boolean).join(' / ');
  function node(tag, className, text) { const element=document.createElement(tag); if(className) element.className=className; if(text!==undefined) element.textContent=text; return element; }
  /* Keyword highlighting (like MobaXterm's syntax highlighting, plus logs and CQL/SQL). Decorations are painted over
     cells the program left in the default colour: the SSH stream, copied text and the program's own colours stay
     as they are. Full-screen programs (vim, less, htop) are left alone. Earlier rules win where matches overlap. */
  const HIGHLIGHT_RULES=[
    {name:'error',color:'#fb7185',re:/\b(?:errors?|failed|failures?|fail|fatal|critical|panic|exception|traceback|denied|refused|forbidden|unauthorized|invalid|cannot|can't|unable to|not found|no such file or directory|segmentation fault|killed|aborted|inactive \(dead\))(?![\w-])/gi},
    {name:'warning',color:'#fcd34d',re:/\b(?:warn|warnings?|deprecated|timeout|timed out|retrying|unreachable|degraded|skipped)(?![\w-])/gi},
    {name:'ok',color:'#6ee7b7',re:/\b(?:ok|success|successful(?:ly)?|succeeded|passed|completed|connected|active \(running\)|listening|healthy|up to date)(?![\w-])/gi},
    {name:'level',color:'#94a3b8',re:/\b(?:DEBUG|TRACE|INFO|NOTICE)\b/g},
    // A quoted value is one colour as a whole (a date or address inside it stays part of the string).
    {name:'string',color:'#fdba74',re:/'[^'\n]*'|"[^"\n]*"/g},
    {name:'url',color:'#7eb6ff',re:/\bhttps?:\/\/[^\s'"<>]+/g},
    {name:'ip',color:'#67e8f9',re:/(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?::\d{1,5}|\/\d{1,2})?(?!\w|\.\d)/g},
    {name:'time',color:'#a5b4fc',re:/\b\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b|\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g},
    {name:'keyword',color:'#c4b5fd',re:/\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|TABLE|KEYSPACE|INDEX|FROM|WHERE|INTO|VALUES|SET|AND|OR|NOT|NULL|PRIMARY|KEY|WITH|ORDER|BY|GROUP|LIMIT|JOIN|ON|AS|USE|DESCRIBE|GRANT|REVOKE|IF|EXISTS|BEGIN|COMMIT|BATCH|APPLY)\b/g},
  ];
  /* Setup › Terminal colors: a template (terminal background/text plus keyword colours), the user's own changes on
     top of it, and keyword groups switched off. Saved in this browser; open terminals follow at once. */
  const COLOR_TEMPLATES=[
    {id:'night',label:'Night',theme:{},colors:{}},
    {id:'classic',label:'Classic black',theme:{background:'#0c0c0c',foreground:'#cccccc',cursor:'#f2f2f2',cursorAccent:'#0c0c0c',selectionBackground:'#ffffff40',black:'#1a1a1a'},
      colors:{error:'#ff5f5f',warning:'#ffd75f',ok:'#5fff87',level:'#8a8a8a',string:'#ffaf5f',url:'#5fafff',ip:'#5fffff',time:'#af87ff',keyword:'#ff87ff'}},
    {id:'ocean',label:'Ocean',theme:{background:'#0b1e2d',foreground:'#cfe3f1',cursor:'#4fd1c5',cursorAccent:'#0b1e2d',selectionBackground:'#2c5a7a99',black:'#12293b'},
      colors:{error:'#ff7a85',warning:'#ffd166',ok:'#4fd1a5',level:'#7f9bb3',string:'#f6bd60',url:'#74c0fc',ip:'#4fd1c5',time:'#b8c0ff',keyword:'#c77dff'}},
    {id:'solarized',label:'Solarized dark',theme:{background:'#002b36',foreground:'#93a1a1',cursor:'#93a1a1',cursorAccent:'#002b36',selectionBackground:'#586e7599',black:'#073642',red:'#dc322f',green:'#859900',yellow:'#b58900',blue:'#268bd2',magenta:'#d33682',cyan:'#2aa198',white:'#eee8d5',brightBlack:'#586e75'},
      colors:{error:'#ff5c57',warning:'#e0b000',ok:'#9ec400',level:'#657b83',string:'#e8743b',url:'#3d9be9',ip:'#2aa198',time:'#8d91e0',keyword:'#e0569a'}},
    {id:'paper',label:'Paper (light)',theme:{background:'#fbfbf8',foreground:'#1f2937',cursor:'#2563eb',cursorAccent:'#fbfbf8',selectionBackground:'#93c5fd88',black:'#1f2937',red:'#b91c1c',green:'#047857',yellow:'#a16207',blue:'#1d4ed8',magenta:'#7e22ce',cyan:'#0e7490',white:'#6b7280',brightBlack:'#4b5563',brightRed:'#dc2626',brightGreen:'#059669',brightYellow:'#ca8a04',brightBlue:'#2563eb',brightMagenta:'#9333ea',brightCyan:'#0891b2',brightWhite:'#111827'},
      colors:{error:'#c81e1e',warning:'#a15c00',ok:'#047857',level:'#6b7280',string:'#b45309',url:'#1d4ed8',ip:'#0e7490',time:'#4f46e5',keyword:'#7e22ce'}},
    {id:'contrast',label:'High contrast',theme:{background:'#000000',foreground:'#ffffff',cursor:'#ffff00',cursorAccent:'#000000',selectionBackground:'#ffffff55'},
      colors:{error:'#ff4040',warning:'#ffff00',ok:'#00ff66',level:'#c0c0c0',string:'#ffa500',url:'#00bfff',ip:'#00ffff',time:'#d0a0ff',keyword:'#ff66ff'}},
  ];
  const COLORS_KEY='ao.ssh.colors',HEX=/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
  let colorsRaw,colorsCache;
  function colorSettings(){
    let raw=null;try{raw=localStorage.getItem(COLORS_KEY);}catch{}
    if(raw===colorsRaw&&colorsCache)return colorsCache;
    let v={};try{v=JSON.parse(raw||'{}')||{};}catch{}
    const pick=(o,ok)=>Object.fromEntries(Object.entries(o&&typeof o==='object'?o:{}).filter(([k,c])=>ok(k)&&typeof c==='string'&&HEX.test(c)));
    colorsRaw=raw;colorsCache={template:COLOR_TEMPLATES.some(t=>t.id===v.template)?v.template:'night',
      colors:pick(v.colors,(k)=>HIGHLIGHT_RULES.some(r=>r.name===k)),theme:pick(v.theme,(k)=>['background','foreground','cursor'].includes(k)),
      off:Array.isArray(v.off)?v.off.filter(k=>HIGHLIGHT_RULES.some(r=>r.name===k)):[]};
    return colorsCache;
  }
  const colorTemplate=(id)=>COLOR_TEMPLATES.find(t=>t.id===(id||colorSettings().template))||COLOR_TEMPLATES[0];
  const ruleColor=(name)=>colorSettings().colors[name]||colorTemplate().colors[name]||HIGHLIGHT_RULES.find(r=>r.name===name)?.color;
  function terminalTheme(){
    const c=colorSettings(),t={...theme,...colorTemplate().theme,...c.theme};
    if(c.theme.background)t.cursorAccent=c.theme.background;
    return t;
  }
  const colorsChanged=()=>{try{window.dispatchEvent(new CustomEvent('ao-terminal-colors'));}catch{}};
  function saveColorSettings(next){
    try{if(next)localStorage.setItem(COLORS_KEY,JSON.stringify(next));else localStorage.removeItem(COLORS_KEY);}catch{}
    colorsChanged();
  }
  function setHighlightOn(on){try{localStorage.setItem('ao.ssh.highlight',on?'1':'0');}catch{}colorsChanged();}
  // Matches as [start, end, color] in string offsets, first rule wins on overlap. Groups switched off are skipped.
  function highlightMatches(text){
    const taken=new Uint8Array(text.length),out=[],off=colorSettings().off;
    for(const rule of HIGHLIGHT_RULES){
      if(off.includes(rule.name))continue;
      const color=ruleColor(rule.name);
      rule.re.lastIndex=0;let m;
      while((m=rule.re.exec(text))){
        if(!m[0]){rule.re.lastIndex++;continue;}
        const start=m.index,end=start+m[0].length;
        if(taken.subarray(start,end).some(Boolean))continue;
        taken.fill(1,start,end);out.push([start,end,color]);
      }
    }
    return out.sort((a,b)=>a[0]-b[0]);
  }
  const highlightOn=()=>{try{return localStorage.getItem('ao.ssh.highlight')!=='0';}catch{return true;}};
  class TerminalHighlighter{
    constructor(term){
      this.term=term;this.entries=new Set();this.fed=0;this.timer=0;
      term.onLineFeed?.(()=>{this.fed++;});
      term.onWriteParsed?.(()=>this.schedule());
    }
    schedule(){if(!this.timer)this.timer=setTimeout(()=>{this.timer=0;this.scan();},60);}
    clear(){for(const e of this.entries)e.marker.dispose();this.entries.clear();}
    // Turning it back on paints the recent scrollback again.
    refresh(){this.clear();this.fed=2000;this.scan();}
    scan(){
      const t=this.term,b=t.buffer?.active;
      if(!b||!highlightOn()||b.type!=='normal'||typeof t.registerDecoration!=='function'){this.fed=0;return;}
      // Screen lines can still change (prompt redraws); lines that scrolled off since the last scan are new.
      const end=b.baseY+t.rows-1,from=Math.max(0,b.baseY-Math.min(this.fed,2000));this.fed=0;
      const at=new Map();
      for(const e of this.entries){if(e.marker.isDisposed||e.marker.line<0)this.entries.delete(e);else at.set(e.marker.line,e);}
      const cell=b.getNullCell?.();
      for(let y=from;y<=end;y++){
        const line=b.getLine(y);if(!line)continue;
        const text=line.translateToString(true),old=at.get(y);
        if(old&&old.text===text)continue;
        if(old){old.marker.dispose();this.entries.delete(old);}
        if(!text.trim())continue;
        const found=highlightMatches(text);if(!found.length)continue;
        // String offset → cell column (wide characters take two cells), and whether the program coloured it.
        const col=[],wide=[],plainCell=[];
        for(let x=0;x<line.length&&col.length<text.length;x++){
          const c=line.getCell(x,cell);if(!c||c.getWidth()===0)continue;
          const chars=c.getChars()||' ',plain=c.isFgDefault();
          for(let k=0;k<chars.length;k++){col.push(x);wide.push(c.getWidth());plainCell.push(plain);}
        }
        const marker=t.registerMarker(y-(b.baseY+b.cursorY));if(!marker)continue;
        for(const [start,end2,color] of found){
          let runStart=-1;
          for(let i=start;i<=end2;i++){
            const ok=i<end2&&i<col.length&&plainCell[i];
            if(ok&&runStart<0)runStart=i;
            if(!ok&&runStart>=0){
              const x=col[runStart],width=col[i-1]+wide[i-1]-x;
              t.registerDecoration({marker,x,width,foregroundColor:color,layer:'bottom'});runStart=-1;
            }
          }
        }
        const entry={marker,text};this.entries.add(entry);
        // Keep the work bounded: the oldest highlighted lines lose their colour first.
        if(this.entries.size>4000){const first=this.entries.values().next().value;first.marker.dispose();this.entries.delete(first);}
      }
    }
  }
  class SSHWorkspace {
    constructor({ api, notify, hosts = () => [] }) {
      this.api=api; this.notify=notify; this.hosts=hosts; this.loaded=false; this.destroyed=false;
      this.broadcastEnabled=false;this.broadcastTargets=new Set();this.broadcastReason='';
      $('sshBroadcastToggle').onclick=()=>{
        const opening=$('sshBroadcastBar').hidden;$('sshBroadcastBar').hidden=!opening;
        if(!opening)this.stopBroadcast();
        else if(!this.broadcastTargets.size)this.selectBroadcastTargets(this.readySessions().map(s=>s.info.id));
        this.renderBroadcast();
      };
      $('sshBroadcastAll').onclick=()=>this.selectBroadcastTargets(this.readySessions().map(s=>s.info.id));
      $('sshBroadcastNone').onclick=()=>this.selectBroadcastTargets([]);
      $('sshBroadcastStart').onclick=()=>this.broadcastEnabled?this.stopBroadcast():this.startBroadcast();
      $('sshBroadcastTargets').onchange=(event)=>{
        const input=event.target.closest('input[data-broadcast-session]');if(!input)return;
        const targets=new Set(this.broadcastTargets);if(input.checked)targets.add(input.dataset.broadcastSession);else targets.delete(input.dataset.broadcastSession);
        this.selectBroadcastTargets([...targets]);
      };
      this._defaultLayout=localStorage.getItem('ao.ssh.layout') || 'single'; if(!capacity[this._defaultLayout])this._defaultLayout='single';
      this.layout=this._defaultLayout;
      $('sshLayout').value=this.layout;
      $('sshLayout').onchange=()=>{this.layout=$('sshLayout').value;localStorage.setItem('ao.ssh.layout',this.layout);this.arrange();};
      // Terminal and keyword colours are chosen in Setup › Terminal colors; open terminals follow at once.
      this.applyColors=()=>{
        if(this.destroyed)return;
        const t=terminalTheme();document.documentElement.style.setProperty('--term-bg',t.background);
        for(const s of this.allSessions?.()||[]){s.term.options.theme=t;if(highlightOn())s.highlight?.refresh();else s.highlight?.clear();}
      };
      window.addEventListener('ao-terminal-colors',this.applyColors);
      window.addEventListener('storage',(e)=>{if(e.key===COLORS_KEY||e.key==='ao.ssh.highlight')this.applyColors();});
      document.documentElement.style.setProperty('--term-bg',terminalTheme().background);
      // The host list collapses from its own « button or the Hosts toolbar button; the choice is remembered.
      const setHosts=this.setHosts=(hidden,remember=true)=>{
        $('sshHosts').classList.toggle('hidden',hidden);$('sshSidebarResizer').hidden=hidden;$('sshExpandHosts').hidden=!hidden;
        $('sshToggleHosts').setAttribute('aria-pressed',String(!hidden));
        if(remember){try{localStorage.setItem('ao.ssh.hostsHidden',hidden?'1':'0');}catch{}}
        requestAnimationFrame(()=>{for(const s of this.sessions.values())this.fit(s);});
      };
      $('sshToggleHosts').onclick=()=>setHosts(!$('sshHosts').classList.contains('hidden'));
      $('sshCollapseHosts').onclick=()=>setHosts(true);
      $('sshExpandHosts').onclick=()=>setHosts(false);
      try{if(localStorage.getItem('ao.ssh.hostsHidden')==='1')setHosts(true,false);}catch{}
      $('sshFullscreen').onclick=async()=>{
        try{
          if(document.fullscreenElement===$('v-ssh')){navigator.keyboard?.unlock?.();await document.exitFullscreen();return;}
          await $('v-ssh').requestFullscreen();
          // In fullscreen the browser can hand Ctrl+W, Ctrl+T, Ctrl+N... to the terminal. Hold Esc to leave.
          try{
            if(!navigator.keyboard?.lock)throw new Error('unsupported');
            await navigator.keyboard.lock();
            const k=window.AOShortcuts,n=(id)=>k?k.label(k.get()[id]):'';
            this.notify(`Fullscreen: ${n('narrowPane')} / ${n('widenPane')} resize pane · ${n('movePaneLeft')} / ${n('movePaneRight')} move pane · ${n('newSession')} new · ${n('nextSession')} next · ${n('closeSession')} close. Hold Esc to leave.`);
          }catch{this.notify('This browser keeps Ctrl+T/W/Tab for itself even in fullscreen. Use Edge or Chrome for these shortcuts.');}
        }catch{this.notify('Fullscreen is unavailable in this browser.');}
      };
      // Fullscreen is a focus mode: only the terminals stay (tabs only when some session is off-screen).
      document.addEventListener('fullscreenchange',()=>{
        const focus=document.fullscreenElement===$('v-ssh');
        if(!focus)navigator.keyboard?.unlock?.();
        $('v-ssh').classList.toggle('ssh-focus',focus);$('sshExitFull').hidden=true;
        if(focus){this.hostsBeforeFocus=$('sshHosts').classList.contains('hidden');setHosts(true,false);$('v-ssh').prepend($('sshBroadcastBar'));}
        else{$('sshTabs').after($('sshBroadcastBar'));if(this.hostsBeforeFocus!==undefined)setHosts(this.hostsBeforeFocus,false);this.hostsBeforeFocus=undefined;}
        $('sshFullscreen').textContent=focus?'Exit fullscreen':'Fullscreen';
        this.arrange();
        // The click left focus on the Fullscreen button; put it back in the terminal so keys reach it.
        if(focus)requestAnimationFrame(()=>this.sessions.get(this.active)?.term.focus());
      });
      // Workspace shortcuts (Setup › Shortcuts), caught before xterm. Browsers deliver Ctrl+T/W/Tab to the page
      // only while the keyboard is locked (Fullscreen); otherwise they keep them for their own tabs.
      document.addEventListener('keydown',(e)=>{
        if(e.type!=='keydown'||!$('v-ssh').classList.contains('on')||document.querySelector('dialog[open]'))return;
        const keys=window.AOShortcuts,id=keys?.match(e),def=id&&keys.byId[id];
        if(!def||def.where==='terminal')return;
        // Typing in the Files path, Ask box or another field keeps its keys.
        if(e.target.matches?.('input,select,textarea:not(.xterm-helper-textarea)'))return;
        if(def.where==='fullscreen'){
          if(document.fullscreenElement!==$('v-ssh')||!e.target.closest?.('.ssh-terminal,.ssh-panel,body'))return;
          // Full-screen programs (vim, nano, less, htop) keep these keys; at a shell prompt they move/resize panes.
          if(this.sessions.get(this.active)?.term.buffer?.active?.type==='alternate')return;
        }
        const act={newSession:()=>this.newSession(),closeSession:()=>this.closeActive(),nextSession:()=>this.cycle(1),prevSession:()=>this.cycle(-1),
          widenPane:()=>this.resizeActive(1),narrowPane:()=>this.resizeActive(-1),movePaneRight:()=>this.moveActive(1),movePaneLeft:()=>this.moveActive(-1)}[id];
        if(!act)return;
        e.preventDefault();e.stopPropagation();act();
      },true);
      // Tooltips and hints name the keys the user chose.
      const keyHints=()=>{
        const k=window.AOShortcuts;if(!k)return;const n=(id)=>k.label(k.get()[id]);
        $('sshFullscreen').title=`Terminals only. ${n('widenPane')} / ${n('narrowPane')} resize pane, ${n('movePaneRight')} / ${n('movePaneLeft')} move pane, ${n('newSession')} new session, ${n('nextSession')} next session, ${n('closeSession')} close session. Hold Esc to leave.`;
        for(const s of this.allSessions())this.toolTips?.(s);
      };
      this.keyHints=keyHints;keyHints();
      window.addEventListener('ao-shortcuts',keyHints);
      $('sshExitFull').onclick=()=>{navigator.keyboard?.unlock?.();document.exitFullscreen?.().catch(()=>{});};
      $('sshPasteSend').onclick=()=>{const item=this.sessions.get(this.pasteTarget);if(item)this.paste(item,$('sshPasteText').value);$('sshPasteDialog').close();};
      this.bindSplitter($('sshSplitX'),'x');this.bindSplitter($('sshSplitY'),'y');
      this.bindSidebar();
      // Toolbar "+ New": a shell on this computer, a saved SSH host, or a new host.
      if($('sshNew'))$('sshNew').onclick=(e)=>{e.stopPropagation();this.showNewMenu($('sshNew'));};
      window.addEventListener('resize',()=>this.arrange());
      // Page exits clean up sessions without opening a native browser prompt.
      window.addEventListener('pagehide',()=>{this.destroyed=true;for(const s of this.allSessions()){clearTimeout(s.aiPoll);clearTimeout(s.retry);s.socket?.close();}});
    }
    /* ---------- SSH tabs ("spaces") ----------
       Each SSH tab holds its own terminals, layout and pane arrangement. The methods below work on the current
       tab through these accessors, so split, broadcast, Ctrl+Tab and the session strip stay inside one tab.
       Which tab a terminal belongs to is remembered in this browser; unknown terminals go to the first tab. */
    space(id=this._space||'main'){
      this._spaces||=new Map();
      if(!this._spaces.has(id))this._spaces.set(id,{sessions:new Map(),visible:[],active:null,layout:this._defaultLayout||'single'});
      return this._spaces.get(id);
    }
    get sessions(){return this.space().sessions;} set sessions(v){this.space().sessions=v;}
    get visible(){return this.space().visible;} set visible(v){this.space().visible=v;}
    get active(){return this.space().active;} set active(v){this.space().active=v;}
    get layout(){return this.space().layout;} set layout(v){this.space().layout=v;}
    allSessions(){return [...(this._spaces||new Map()).values()].flatMap(sp=>[...sp.sessions.values()]);}
    spaceMap(){try{const m=JSON.parse(localStorage.getItem('ao.ssh.sessionSpace')||'{}');return m&&typeof m==='object'?m:{};}catch{return {};}}
    rememberSpace(id,space){try{const m=this.spaceMap();if(space)m[id]=space;else delete m[id];localStorage.setItem('ao.ssh.sessionSpace',JSON.stringify(m));}catch{}}
    // Terminals to offer again when they are gone (the Orchestrator restarted): what was opened, and in which SSH tab.
    // Saved with the other SSH tab settings on this computer's Orchestrator. Never a password: only the host target.
    reopenMap(){try{const m=JSON.parse(localStorage.getItem('ao.ssh.reopen')||'{}');return m&&typeof m==='object'?m:{};}catch{return {};}}
    // The last 5 SSH targets opened (no passwords), newest first: the Recent list in the host browser.
    rememberRecent(target,title){
      const t={name:target.name||'',host:target.host,user:target.user||'',port:target.port||'',label:target.label||title||target.host};
      if(!t.host)return;const id=(x)=>`${x.user}@${x.name||x.host}:${x.port||22}`;
      let list=[];try{list=JSON.parse(localStorage.getItem('ao.ssh.recent')||'[]');}catch{}
      list=[{...t,at:Date.now()},...(Array.isArray(list)?list:[]).filter(x=>x&&id(x)!==id(t))].slice(0,5);
      try{localStorage.setItem('ao.ssh.recent',JSON.stringify(list));}catch{}
      try{window.dispatchEvent(new CustomEvent('ao-ssh-recent'));}catch{}
    }
    rememberReopen(id,entry){try{const m=this.reopenMap();if(entry)m[id]=entry;else delete m[id];localStorage.setItem('ao.ssh.reopen',JSON.stringify(m));}catch{}}
    async offerReopen(gone){
      const names=gone.map(([,e])=>e.title||e.target?.host||'Terminal');
      const ok=await window.AODialog.confirm(`${gone.length} terminal${gone.length>1?'s':''} from last time ${gone.length>1?'are':'is'} no longer running (the Orchestrator restarted, or closed ${gone.length>1?'them':'it'} while no page was open):\n\n${names.slice(0,12).join('\n')}${names.length>12?'\n…':''}\n\nReopen ${gone.length>1?'them':'it'} in the same SSH tabs?`);
      for(const [id] of gone)this.rememberReopen(id,null);
      if(!ok)return;
      const known=(window.sshSpaces?.()||[{id:'main'}]).map(x=>x.id),prev=this._space;
      for(const [,e] of gone){
        this._space=known.includes(e.space)?e.space:known[0]||'main';
        try{await this.open(e.target);}catch(err){this.notify(`${e.title||'Terminal'}: ${err.message}`);}
      }
      this._space=prev;this.arrange();
    }
    // The SSH tab a terminal belongs to: the one recorded for it if that tab still exists, else the first tab.
    spaceOf(id){
      const known=(window.sshSpaces?.()||[{id:'main'}]).map(x=>x.id),recorded=this.spaceMap()[id];
      return known.includes(recorded)?recorded:known[0]||'main';
    }
    setSpace(id){
      id=id||'main';
      if(id!==(this._space||'main')){if(this.broadcastEnabled)this.stopBroadcast('Another SSH tab was opened. Broadcast stopped.');this.hideMenu();}
      this._space=id;$('sshLayout').value=this.layout;this.arrange();
      requestAnimationFrame(()=>this.sessions.get(this.active)?.term.focus());
    }
    // Deleting an SSH tab disconnects its terminals.
    async closeSpace(id){
      const prev=this._space||'main';this._space=id;
      try{for(const sid of [...this.sessions.keys()])await this.close(sid,false);}
      finally{this._space=prev;}
      this._spaces?.delete(id);
    }
    async load() {
      if(!this.loaded){
        const [data,local]=await Promise.all([this.api('ssh/sessions'),this.api('terminal').catch(()=>({sessions:[],shells:[]}))]);
        this.shells=local.shells||[];this.localCwd=local.cwd||'';this.renderShells();
        const all=[...data.sessions,...(local.sessions||[])];
        for(const info of all.sort((a,b)=>String(a.startedAt).localeCompare(String(b.startedAt)))){
          const prev=this._space;this._space=this.spaceOf(info.id);try{this.mount(info);}finally{this._space=prev;}
        }
        this.loaded=true;
        const live=new Set(all.map(x=>x.id)),gone=Object.entries(this.reopenMap()).filter(([id])=>!live.has(id));
        if(gone.length)setTimeout(()=>this.offerReopen(gone).catch(e=>this.notify(e.message)));
      }
      this.arrange();
    }
    // "This computer" in the host list: one button per shell the server found (PowerShell, WSL distros, Git Bash, cmd).
    renderShells(){
      const box=$('sshLocalShells');if(!box)return;box.replaceChildren();
      const shells=this.shells||[];
      const card=$('sshLocalCard');
      if(card&&!card.dataset.bound){card.dataset.bound='1';
        card.onclick=(e)=>{if(!e.target.closest('button')&&(this.shells||[]).length)this.openLocal('');};
        card.onkeydown=(e)=>{if(e.key==='Enter'&&e.target===card&&(this.shells||[]).length){e.preventDefault();this.openLocal('');}};}
      if(card)card.setAttribute('aria-label',shells.length?`Open ${shells[0].label} on this computer`:'Local shells are turned off');
      if(!shells.length){box.append(node('div','muted','Local terminal is turned off on this computer.'));return;}
      for(const sh of shells){const b=node('button','ssh-shell',sh.label);b.type='button';b.dataset.shell=sh.id;b.title=`Open ${sh.label} on this computer`;b.onclick=()=>this.openLocal(sh.id);box.append(b);}
    }
    async openLocal(shell){try{return await this.open({local:true,shell:shell||''});}catch(e){this.notify(e.message);}}
    // Terminal view: show a local shell, opening the default one when none is running.
    async ensureLocal(){
      await this.load();
      const live=[...this.sessions.values()].find(s=>isLocal(s)&&!s.closed);
      if(live){this.activate(live.info.id);return;}
      if((this.shells||[]).length)await this.openLocal('');
    }
    async open(target,{replace}={}) {
      const info=target.local?{session:await this.api('terminal/sessions','POST',{shell:target.shell||'',cols:target.cols,rows:target.rows,from:target.from||''})}:await this.api('ssh/open','POST',target); const s=this.mount(info.session);
      this.rememberSpace(s.info.id,this._space||'main');
      {const {cols,rows,password,from,...again}=target;this.rememberReopen(s.info.id,{space:this._space||'main',target:again,title:s.info.title});if(replace)this.rememberReopen(replace,null);}
      if(!target.local&&!replace)this.rememberRecent(target,s.info.title);
      if(replace&&this.sessions.has(replace)){
        // Reconnect in place: same tab position and same pane as the session it replaces.
        const entries=[...this.sessions].filter(([id])=>id!==s.info.id);
        const at=entries.findIndex(([id])=>id===replace);entries.splice(at+1,0,[s.info.id,s]);this.sessions=new Map(entries);
        this.visible=this.visible.filter(id=>id!==s.info.id);const slot=this.visible.indexOf(replace);
        if(slot>=0)this.visible[slot]=s.info.id;
        this.active=s.info.id;
      }
      else if(this.sessions.size===2&&this.layout==='single'){this.layout='columns';$('sshLayout').value=this.layout;this.visible=[...this.sessions.keys()];}
      else if(this.sessions.size>2&&this.sessions.size<=8&&growth.includes(this.layout)&&this.sessions.size>capacity[this.layout]){
        // Grow just enough to keep every session on screen (up to eight panes).
        this.layout=growth.find(l=>capacity[l]>=this.sessions.size);$('sshLayout').value=this.layout;this.visible=[...this.sessions.keys()];
      }
      this.activate(s.info.id);
      if(window.innerWidth<=760){$('sshHosts').classList.add('hidden');$('sshSidebarResizer').hidden=true;}
      return s.info.id;
    }
    mount(info) {
      info=norm(info);
      if(this.sessions.has(info.id))return this.sessions.get(info.id);
      const s={info,seq:0,fontSize:TERMINAL_FONT_SIZE,socket:null,closed:info.status==='closed',loginPhase:true,loginTail:'',loginLine:'',screenTail:'',cwd:'',userTyped:false};
      if(info.kind==='local'){s.loginPhase=false;s.cwd=String(info.cwd||'').replace(/\\/g,'/');}
      s.panel=node('section','ssh-panel'+(info.kind==='local'?' ssh-panel-local':''));s.panel.dataset.session=info.id;
      // The pane title doubles as a host switcher; it and "+" open the searchable host picker.
      s.head=node('div','ssh-panel-head'); s.hostPick=node('button','ssh-panel-name ssh-panel-host');s.hostPick.type='button';s.hostPick.setAttribute('aria-haspopup','menu');
      this.fillHostPick(s);s.hostPick.onclick=(e)=>{e.stopPropagation();this.showHostPicker(s.hostPick,{onPick:(h)=>this.switchHost(s,h)});};
      s.state=node('span','ssh-panel-state','Opening');
      const tools=node('div','ssh-panel-tools');
      s.filesToggle=node('button','ssh-files-toggle','Files');s.filesToggle.title=info.kind==='local'?'Browse, download and upload files on this computer':'Browse, download and upload files on this server';s.filesToggle.onclick=()=>this.toggleFiles(s);tools.append(s.filesToggle);
      s.addPane=node('button','ssh-add-pane','+');s.addPane.type='button';s.addPane.title='Open a new terminal to the right (this host or another one)';s.addPane.setAttribute('aria-label','Open a new terminal to the right');s.addPane.setAttribute('aria-haspopup','menu');
      s.addPane.onclick=(e)=>{e.stopPropagation();this.showHostPicker(s.addPane,{onPick:(h)=>this.openBeside(s,h),
        extra:s.local?[]:[{label:isLocal(s)?`Same shell — ${s.info.title}`:`Same host — ${s.info.title}`,run:()=>this.openBeside(s,{...s.info.target,label:s.info.title})}]});};
      tools.append(s.addPane);
      s.aiToggle=node('button','ssh-ai-toggle','✦ Ask');s.aiToggle.title=info.kind==='local'?'Ask your subscription agent to work in this terminal\'s folder on this computer':'Ask your subscription agent about this SSH session';s.aiToggle.onclick=()=>this.toggleAssistant(s);tools.append(s.aiToggle);
      for(const [label,tip,fn] of [['Copy','Copy selected text (selecting with the mouse already copies; also Ctrl+Shift+C)',()=>this.copy(s)],['Paste','Paste clipboard (right-click, Ctrl+Shift+V or Shift+Insert)',()=>this.readClipboard(s)],['A−','Decrease font size',()=>this.zoom(s,-1)],['A+','Increase font size',()=>this.zoom(s,1)],['⫽',info.kind==='local'?'Split: open another terminal with this shell beside this one (Ctrl+Shift+D)':'Split: open another session to this host beside this one (Ctrl+Shift+D)',()=>this.split(s)],['↻',info.kind==='local'?'Restart this terminal':'Reconnect SSH',()=>this.reconnect(s)]]){
        const b=node('button','',label);b.title=tip;b.onclick=fn;tools.append(b);(s.toolButtons||={})[label]=b;
      }
      const close=node('button','','×');close.title=info.kind==='local'?'Close this terminal':'Close this SSH session';close.onclick=()=>this.close(s.info.id);tools.append(close);
      s.head.append(s.hostPick,s.state,tools);s.body=node('div','ssh-terminal');
      s.main=node('div','ssh-panel-main');s.main.append(s.body);s.panel.append(s.head,s.main);
      // xterm measures the terminal after it is attached to a visible container.
      $('sshPanels').append(s.panel);
      // xterm maps the mouse with screen pixels but lays out cells in CSS pixels, so under the page zoom
      // (html { zoom: 0.8 }) a drag selected a line above the pointer. The terminal cancels the page zoom
      // and scales its font instead: same look, mouse and selection land on the right cell.
      s.body.style.zoom=String(1/zoom());
      s.term=new Terminal({theme:terminalTheme(),fontFamily:'Consolas, "Cascadia Code", "SF Mono", monospace',fontSize:termFont(TERMINAL_FONT_SIZE),lineHeight:1.2,cursorBlink:true,scrollback:5000,allowProposedApi:true,convertEol:false,rightClickSelectsWord:false});
      s.fit=new FitAddon.FitAddon();s.term.loadAddon(s.fit);s.term.open(s.body);
      // Decorations (keyword highlighting) are a proposed xterm API; nothing else uses proposed features.
      s.highlight=new TerminalHighlighter(s.term);
      // A remote escape sequence must never write to the local clipboard.
      s.term.parser.registerOscHandler(52,()=>true);
      // OSC 7 (file://host/path) reports the shell's folder: the Files panel follows it.
      s.term.parser.registerOscHandler(7,(data)=>{this.onCwd(s,data);return true;});
      // OSC 9;9 ("C:\path") is how local PowerShell and cmd panes report their folder; the server reads it
      // and sends the pane's folder in its state, so here it is only kept off the screen.
      s.term.parser.registerOscHandler(9,(data)=>/^9;/.test(data));
      s.term.onKey(({key})=>{s.userKey=key;queueMicrotask(()=>{if(s.userKey===key)s.userKey=null;});});
      s.term.onData((text)=>{
        // Device replies, focus reports and mouse reports belong only to their own PTY.
        const composed=(s.composing||s.compositionPending)&&!/[\x00-\x1f\x7f]/.test(text);
        const fromUser=!s.directInput&&(s.userKey===text||s.userInputText===text||composed);
        s.userKey=null;if(composed)s.compositionPending=false;
        this.sendInput(s,text,fromUser);
      });
      s.body.addEventListener('input',(event)=>{
        s.userInputText=event.data;clearTimeout(s.inputTimer);
        s.inputTimer=setTimeout(()=>{s.userInputText=null;},0);
      },true);
      s.body.addEventListener('compositionstart',()=>{s.composing=true;},true);
      s.body.addEventListener('compositionend',()=>{
        s.composing=false;s.compositionPending=true;clearTimeout(s.compositionTimer);
        s.compositionTimer=setTimeout(()=>{s.compositionPending=false;},250);
      },true);
      s.body.addEventListener('paste',(event)=>{
        const text=event.clipboardData?.getData('text/plain');if(text===undefined)return;
        event.preventDefault();event.stopPropagation();this.paste(s,text);
      },true);
      s.term.attachCustomKeyEventHandler((e)=>this.handleKey(s,e));
      // Mouse: select with the left button = copy; right-click = paste; Shift+right-click = menu (Select all...).
      s.body.addEventListener('contextmenu',(e)=>{
        e.preventDefault();e.stopPropagation();this.activate(info.id,false);
        if(e.shiftKey||e.ctrlKey||e.metaKey)this.showMenu(s,e.clientX,e.clientY);else if(!s.closed)this.readClipboard(s);
      },true);
      // xterm finishes the selection on mouseup; read it after that handler has run.
      s.body.addEventListener('mouseup',(e)=>{if(e.button===0)setTimeout(()=>this.copyOnSelect(s),0);});
      s.body.addEventListener('pointerdown',()=>this.activate(info.id,false));
      s.body.addEventListener('focusin',()=>{if(this.active!==info.id)this.activate(info.id,false);});
      s.term.onResize(({cols,rows})=>{if(s.socket?.readyState===WebSocket.OPEN)s.socket.send(JSON.stringify({type:'resize',cols,rows}));});
      s.observer=new ResizeObserver(()=>{clearTimeout(s.resizeTimer);s.resizeTimer=setTimeout(()=>this.fit(s),70);});s.observer.observe(s.body);
      this.sessions.set(info.id,s);if(!this.active)this.active=info.id;
      if(this.visible.length<capacity[this.layout])this.visible.push(info.id);
      this.toolTips(s);this.connect(s);this.buildAssistant(s);return s;
    }
    connect(s) {
      if(this.destroyed||!this.sessions.has(s.info.id))return;
      s.state.textContent='Linking';
      const scheme=location.protocol==='https:'?'wss:':'ws:';
      s.socket=new WebSocket(`${scheme}//${location.host}/api/${isLocal(s)?'terminal':'ssh'}/sessions/${s.info.id}/socket?since=${s.seq}`);
      // Always tell the PTY the terminal size once connected: xterm usually fits the pane before the socket
      // opens, and that resize event is dropped. Without this the shell kept its default 100 columns while
      // xterm showed more, so long input wrapped differently and the cursor jumped into the middle of text.
      s.socket.onopen=()=>{
        s.state.textContent=s.closed?'Closed':'Live';this.fit(s);this.renderTabs();
        if(s.term.cols&&s.term.rows)s.socket.send(JSON.stringify({type:'resize',cols:s.term.cols,rows:s.term.rows}));
      };
      s.socket.onmessage=(event)=>{
        const message=JSON.parse(event.data);
        if(message.type==='data'&&message.seq>s.seq){s.seq=message.seq;s.term.write(message.data);this.trackLogin(s,message.data);s.screenTail=(s.screenTail+message.data).slice(-600);this.scheduleFollow(s);}
        else if(message.type==='state'){s.info=norm(message.session);if(isLocal(s)&&s.info.cwd){s.cwd=String(s.info.cwd).replace(/\\/g,'/');}s.closed=s.info.status==='closed';s.local=s.info.phase==='local'&&!isLocal(s);if(s.local){s.loginPhase=false;s.loginLine='';}s.state.textContent=s.closed?'Closed':s.local||isLocal(s)?'Local':'Live';this.markLocal(s);this.renderTabs();}
        else if(message.type==='reset'){s.term.reset();s.term.writeln('\x1b[90m'+message.message+'\x1b[0m');}
        else if(message.type==='exit'){
          if(s.exitShown)return;s.exitShown=true;
          s.closed=true;s.info.status='closed';s.state.textContent='Closed';
          const code=message.exitCode;
          // The server explains ssh failures (wrong password, refused, host key...) from the output.
          if(message.message)s.term.writeln(`\r\n\x1b[1;31m${message.message}\x1b[0m`);
          s.term.writeln(`\r\n\x1b[90m[${isLocal(s)?'Terminal':'SSH session'} ended${code!=null?' · exit '+code:''}]\x1b[0m`);
          s.term.writeln(`\x1b[90mPress \x1b[37mEnter\x1b[90m or \x1b[37mCtrl+C\x1b[90m to ${isLocal(s)?'start it':'connect'} again.\x1b[0m`);
          if(message.message&&this.active===s.info.id)this.notify(message.message);
          this.renderTabs();
        }
        else if(message.type==='error'){s.term.writeln('\r\n\x1b[31m'+message.message+'\x1b[0m');}
      };
      s.socket.onerror=()=>{};
      s.socket.onclose=async()=>{
        if(this.broadcastEnabled&&this.broadcastTargets.has(s.info.id))this.stopBroadcast(`${s.info.title} disconnected. Broadcast stopped.`);
        else this.renderBroadcast();
        if(!this.sessions.has(s.info.id)||this.destroyed||s.closed)return;
        s.state.textContent='Reconnecting';
        try{
          const data=await this.api(isLocal(s)?'terminal':'ssh/sessions');
          if(!data.sessions.some(info=>info.id===s.info.id)){
            s.closed=true;s.info.status='closed';s.state.textContent='Expired';
            s.term.writeln(`\r\n\x1b[90m[This session is no longer on the server. Press Enter to start a new ${isLocal(s)?'terminal':'SSH session'}.]\x1b[0m`);this.renderTabs();return;
          }
        }catch{}
        if(this.sessions.has(s.info.id)&&!this.destroyed&&!s.closed)s.retry=setTimeout(()=>this.connect(s),2000);
      };
    }
    // Ctrl+C and Ctrl+V always belong to the program in the terminal (interrupt, vim visual block, nano page down…).
    // Copy and paste: right-click menu, Ctrl+Shift+C / Ctrl+Shift+V, Shift+Insert, or Cmd+C / Cmd+V on a Mac.
    // Returning false without preventDefault lets the browser raise its native paste event, which the capture
    // listener above sends to the PTY.
    handleKey(s,e){
      if(e.type!=='keydown')return true;
      const ctrl=e.ctrlKey||e.metaKey;
      // Terminal shortcuts from Setup › Shortcuts (split, copy, paste, text size). Workspace shortcuts were
      // already handled by the document listener; a key it did not use (Shift+← outside Fullscreen) reaches the shell.
      const id=window.AOShortcuts?.match(e);
      // Copy key with nothing selected (often Ctrl+C pressed while Shift is still down, e.g. Unikey/EVKey's
      // Ctrl+Shift switch): the user wants to stop the command, so it interrupts like Ctrl+C, as Windows Terminal does.
      if(id==='copy'){e.preventDefault();if(s.term.hasSelection?.()??!!s.term.getSelection?.())this.copy(s,true);else this.sendInput(s,'\x03',true);return false;}
      if(id==='paste'){
        // Ctrl/Cmd+V-style keys and Shift+Insert raise the browser's own paste event; any other key reads the clipboard.
        if((ctrl&&e.code==='KeyV')||(e.shiftKey&&e.code==='Insert'))return false;
        e.preventDefault();this.readClipboard(s);return false;
      }
      // Split defaults to Ctrl+Shift+D: plain Ctrl+D stays EOF / logout for the shell unless the user rebinds it.
      if(id==='split'){e.preventDefault();this.split(s);return false;}
      if(id==='fontBigger'||id==='fontSmaller'||id==='fontReset'){e.preventDefault();this.zoom(s,id==='fontBigger'?1:id==='fontSmaller'?-1:TERMINAL_FONT_SIZE-s.fontSize);return false;}
      if(s.closed&&!e.altKey&&(e.key==='Enter'||(e.ctrlKey&&!e.shiftKey&&e.code==='KeyC'))){e.preventDefault();this.reconnect(s);return false;}
      // OpenSSH on Windows ignores Ctrl+C while it reads a password: cancel the attempt here.
      if(e.ctrlKey&&!e.shiftKey&&!e.altKey&&e.code==='KeyC'&&this.atLoginPrompt(s)&&s.socket?.readyState===WebSocket.OPEN){
        e.preventDefault();s.term.write('^C\r\n');s.socket.send(JSON.stringify({type:'cancel'}));return false;
      }
      // Every other Ctrl combination belongs to the terminal, not the page: Ctrl+digits, Ctrl+Shift+letters,
      // zoom keys... xterm still sends its control sequence. Ctrl+Alt (AltGr characters) and DevTools stay with
      // the browser. Ctrl+W/T/N/Tab are reserved by browsers; only Fullscreen (keyboard lock) can take them.
      if(ctrl&&!e.altKey&&!/^(Control|Shift|Alt|Meta)(Left|Right)$/.test(e.code)){
        if(e.code==='Slash'&&!e.shiftKey){e.preventDefault();this.sendInput(s,'\x1f',true);return false;}
        if(!(e.shiftKey&&['KeyI','KeyJ'].includes(e.code)))e.preventDefault();
      }
      return true;
    }
    // Pane buttons name the keys chosen in Setup › Shortcuts.
    toolTips(s){
      const k=window.AOShortcuts,b=s.toolButtons;if(!k||!b)return;
      const n=(id)=>k.get()[id]?` (${k.label(k.get()[id])})`:'';
      if(b.Copy)b.Copy.title=`Copy selected text; selecting with the mouse already copies${n('copy')}`;
      if(b.Paste)b.Paste.title=`Paste the clipboard; right-click also pastes${n('paste')}`;
      if(b['A−'])b['A−'].title=`Decrease font size${n('fontSmaller')}`;
      if(b['A+'])b['A+'].title=`Increase font size${n('fontBigger')}`;
      if(b['⫽'])b['⫽'].title=`${isLocal(s)?'Split: open another terminal with this shell beside this one':'Split: open another session to this host beside this one'}${n('split')}`;
    }
    trackLogin(s,data){
      if(!s.loginPhase)return;
      s.loginTail=(s.loginTail+data).slice(-4096);
      const lines=plain(s.loginTail).split('\n');s.loginLine=lines.pop();
      // Any ordinary line (MOTD, shell output, a banner) ends the login phase; that only
      // turns off the Ctrl+C cancel shortcut, never the other way round.
      if(lines.some(line=>!PRE_LOGIN_LINE.test(line.trim()))){s.loginPhase=false;s.loginTail='';s.loginLine='';}
    }
    atLoginPrompt(s){return s.loginPhase&&!s.closed&&LOGIN_PROMPT.test((s.loginLine||'').trim());}
    /* ---------- Follow terminal folder ---------- */
    followEnabled(){try{return localStorage.getItem('ao.ssh.follow')!=='0';}catch{return true;}}
    // After login, once the shell sits at a Unix-looking prompt and the user has not typed yet, add a
    // per-session hook (bash PROMPT_COMMAND / zsh precmd) that reports the folder with OSC 7.
    // The backend captures setup echo before it enters terminal history; nothing is written remotely.
    scheduleFollow(s){
      if(isLocal(s)||s.followSent||s.cwd||s.loginPhase||s.closed||s.local||!this.followEnabled())return;
      clearTimeout(s.followTimer);
      s.followTimer=setTimeout(()=>{
        if(s.followSent||s.cwd||s.userTyped||s.closed||s.local||s.socket?.readyState!==WebSocket.OPEN)return;
        // tmux/screen (or a full-screen app) runs on the alternate screen: it neither forwards the folder
        // report nor lets the setup echo be hidden, so typing the hook there would only show it.
        if(s.term?.buffer?.active?.type==='alternate')return;
        const line=plain(s.screenTail).split('\n').pop().trimEnd();
        if(!/[$#%>]$/.test(line)||!/[@:~/\]]/.test(line)||line.length>200)return;
        s.followSent=true;
        s.socket.send(JSON.stringify({type:'followCwd'}));
      },700);
    }
    onCwd(s,data){
      // Local panes: the server turns the report into a real folder (Git Bash /tmp, /c/...) and sends it in the state.
      if(isLocal(s))return;
      let dir='';
      try{const u=new URL(String(data));if(u.protocol==='file:')dir=decodeURIComponent(u.pathname);}catch{}
      if(!dir||dir===s.cwd)return;
      s.cwd=dir;
      if(s.aiDirectory&&!s.aiDirectoryEdited)s.aiDirectory.value=dir;
      if(s.files&&!s.files.hidden&&s.followBox?.checked)this.filesLoad(s,dir);
    }
    /* ---------- Files: browse, download, upload, push to HTTP (over SSH, nothing installed remotely) ---------- */
    toggleFiles(s){
      if(!s.files)this.buildFiles(s);
      s.files.hidden=!s.files.hidden;s.filesToggle.classList.toggle('on',!s.files.hidden);
      if(!s.files.hidden&&s.ai){s.ai.hidden=true;s.aiToggle.classList.remove('on');clearTimeout(s.aiPoll);}
      this.fit(s);
      if(!s.files.hidden&&!s.filesPath)this.filesLoad(s,s.cwd||'~');
    }
    buildFiles(s){
      const f=s.files=node('aside','ssh-files');f.hidden=true;f.setAttribute('aria-label','Files on '+where(s));
      const head=node('div','ssh-files-head');
      s.pathInput=node('input','mono');s.pathInput.setAttribute('aria-label','Folder path');s.pathInput.value='~';
      s.pathInput.onkeydown=(e)=>{if(e.key==='Enter'){e.preventDefault();this.filesLoad(s,s.pathInput.value.trim()||'~');}};
      const up=node('button','','↑');up.title='Parent folder';up.onclick=()=>{const p=s.filesPath||'/';this.filesLoad(s,p==='/'?'/':p.replace(/\/[^/]*\/?$/,'')||'/');};
      const reload=node('button','','⟳');reload.title='Refresh';reload.onclick=()=>this.filesLoad(s,s.filesPath||'~');
      const term=node('button','','⌂');term.title='Go to the terminal folder';term.onclick=()=>this.filesLoad(s,s.cwd||'~');
      const close=node('button','','×');close.title='Hide files';close.onclick=()=>this.toggleFiles(s);
      head.append(up,s.pathInput,reload,term,close);
      const opts=node('label','ssh-files-follow');s.followBox=node('input');s.followBox.type='checkbox';s.followBox.checked=this.followEnabled();
      s.followBox.onchange=()=>{try{localStorage.setItem('ao.ssh.follow',s.followBox.checked?'1':'0');}catch{}if(s.followBox.checked&&s.cwd)this.filesLoad(s,s.cwd);};
      opts.append(s.followBox,node('span','','Follow terminal folder'));
      s.filesNote=node('div','ssh-files-note','');
      s.filesLogin=node('form','ssh-files-login');s.filesLogin.hidden=true;
      const pw=node('input');pw.type='password';pw.autocomplete='off';pw.placeholder=isLocal(s)?'':`Password for ${s.info.target.user||'user'}@${s.info.target.host}`;pw.setAttribute('aria-label','Server password');
      const go=node('button','primary','Connect');go.type='submit';
      s.filesLogin.append(node('div','','Files use a separate SSH connection. Enter the server password once; it stays in memory until this session closes.'),pw,go);
      s.filesLogin.onsubmit=async(e)=>{e.preventDefault();go.disabled=true;
        try{this.filesRender(s,await this.api(`ssh/sessions/${s.info.id}/files/login`,'POST',{password:pw.value,path:s.filesWanted||'~'}));pw.value='';s.filesLogin.hidden=true;}
        catch(err){s.filesNote.textContent=err.message;}finally{go.disabled=false;}};
      s.filesList=node('div','ssh-files-list');s.filesList.setAttribute('role','list');
      s.filesList.addEventListener('dragover',(e)=>{if([...(e.dataTransfer?.types||[])].includes('Files')){e.preventDefault();s.filesList.classList.add('drop');}});
      s.filesList.addEventListener('dragleave',()=>s.filesList.classList.remove('drop'));
      s.filesList.addEventListener('drop',(e)=>{e.preventDefault();s.filesList.classList.remove('drop');this.filesUpload(s,[...e.dataTransfer.files]);});
      const foot=node('div','ssh-files-foot');
      const pick=node('input');pick.type='file';pick.multiple=true;pick.hidden=true;pick.onchange=()=>{this.filesUpload(s,[...pick.files]);pick.value='';};
      const upload=node('button','','Upload…');upload.onclick=()=>pick.click();
      foot.append(upload,pick,node('span','faint','or drop files on the list'));
      s.pushBox=node('form','ssh-files-push');s.pushBox.hidden=true;
      f.append(head,opts,s.filesNote,s.filesLogin,s.filesList,s.pushBox,foot);s.main.append(f);
    }
    async filesLoad(s,dir){
      if(!s.files)return;
      s.filesWanted=dir;s.filesNote.textContent='Loading…';
      try{this.filesRender(s,await this.api(`ssh/sessions/${s.info.id}/files?path=${encodeURIComponent(dir)}`));s.filesLogin.hidden=true;}
      catch(e){
        s.filesNote.textContent=e.message;
        // api() throws on non-2xx; a 401 here means the session needs a password for the file channel.
        if(/password/i.test(e.message)){s.filesLogin.hidden=false;s.filesLogin.querySelector('input').focus();}
      }
    }
    filesRender(s,data){
      s.filesPath=data.path;s.pathInput.value=data.path;s.filesNote.textContent='';
      s.filesList.replaceChildren();
      const size=(n)=>n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':n<1073741824?(n/1048576).toFixed(1)+' MB':(n/1073741824).toFixed(2)+' GB';
      const full=(name)=>(data.path.endsWith('/')?data.path:data.path+'/')+name;
      if(!data.entries.length)s.filesList.append(node('div','ssh-files-empty','Empty folder'));
      for(const e of data.entries){
        const row=node('div','ssh-files-row '+e.type);row.setAttribute('role','listitem');
        const name=node('button','name',(e.type==='dir'?'▸ ':e.type==='link'?'↪ ':'')+e.name);name.title=e.link?`${e.name} → ${e.link}`:e.name;
        name.onclick=()=>{if(e.type==='dir')this.filesLoad(s,full(e.name));else if(e.type==='link')this.filesLoad(s,full(e.name)).catch(()=>{});};
        const meta=node('span','meta',e.type==='dir'?e.modified:`${size(e.size)} · ${e.modified}`);
        const acts=node('span','acts');
        const dl=node('button','','⬇');dl.title=e.type==='dir'?'Download as .tar.gz':'Download';dl.onclick=()=>this.filesDownload(s,full(e.name),e.type==='dir');acts.append(dl);
        if(e.type==='file'){const push=node('button','','↗');push.title='Push to an HTTP URL';push.onclick=()=>this.filesPushForm(s,full(e.name),e.size);acts.append(push);}
        row.append(name,meta,acts);s.filesList.append(row);
      }
    }
    filesDownload(s,file,folder){
      const a=document.createElement('a');a.href=`/api/ssh/sessions/${s.info.id}/files/download?path=${encodeURIComponent(file)}${folder?'&folder=1':''}`;
      a.download='';document.body.append(a);a.click();a.remove();
      this.notify(`Downloading ${file.split('/').pop()}${folder?'.tar.gz':''}…`);
    }
    async filesUpload(s,list){
      if(!list.length||!s.filesPath)return;
      for(const file of list){
        let overwrite=false;
        for(;;){
          s.filesNote.textContent=`Uploading ${file.name} (${Math.ceil(file.size/1024)} KB)…`;
          const r=await fetch(`/api/ssh/sessions/${s.info.id}/files/upload?dir=${encodeURIComponent(s.filesPath)}&name=${encodeURIComponent(file.name)}${overwrite?'&overwrite=1':''}`,{method:'PUT',headers:{'content-type':'application/octet-stream'},body:file});
          if(r.status===409&&!overwrite&&await window.AODialog.confirm(`${file.name} already exists in ${s.filesPath}. Replace it?`)){overwrite=true;continue;}
          if(!r.ok){const j=await r.json().catch(()=>({}));s.filesNote.textContent=j.error||`Upload failed (${r.status})`;if(r.status!==409)return;}
          break;
        }
      }
      s.filesNote.textContent='';this.filesLoad(s,s.filesPath);this.notify(`Uploaded ${list.length} file${list.length>1?'s':''} to ${s.filesPath}`);
    }
    filesPushForm(s,file,bytes){
      const box=s.pushBox;box.replaceChildren();box.hidden=false;
      let saved={};try{saved=JSON.parse(localStorage.getItem('ao.ssh.push')||'{}');}catch{}
      const url=node('input','mono');url.placeholder='https://example.com/upload/file.tar.gz';url.value=saved.url||'';url.setAttribute('aria-label','Destination URL');
      const method=node('select');for(const m of ['PUT','POST']){const o=node('option','',m);o.value=m;method.append(o);}method.value=saved.method||'PUT';
      const headers=node('textarea','mono');headers.rows=2;headers.placeholder='Optional headers, one per line\nAuthorization: Bearer …';headers.setAttribute('aria-label','Request headers');
      const send=node('button','primary','Push');send.type='submit';const cancel=node('button','','Cancel');cancel.type='button';cancel.onclick=()=>{box.hidden=true;};
      const status=node('div','ssh-files-note','');
      const row=node('div','row');row.append(method,send,cancel);
      box.append(node('b','',`Push ${file.split('/').pop()} (${Math.ceil(bytes/1024)} KB) to HTTP`),url,headers,row,status);
      box.onsubmit=async(e)=>{e.preventDefault();send.disabled=true;status.textContent='Sending from this computer…';
        try{localStorage.setItem('ao.ssh.push',JSON.stringify({url:url.value,method:method.value}));}catch{}
        try{const r=await this.api(`ssh/sessions/${s.info.id}/files/push`,'POST',{path:file,url:url.value,method:method.value,headers:headers.value});
          status.textContent=`${r.ok?'Done':'Server answered'} · HTTP ${r.status}${r.body?' · '+r.body.slice(0,200):''}`;status.classList.toggle('bad',!r.ok);}
        catch(err){status.textContent=err.message;status.classList.add('bad');}
        finally{send.disabled=false;}};
      url.focus();
    }
    /* ---------- CLI agent: one conversation and target per SSH session ---------- */
    toggleAssistant(s){
      if(!s.ai)this.buildAssistant(s);
      s.ai.hidden=!s.ai.hidden;s.aiToggle.classList.toggle('on',!s.ai.hidden);
      if(!s.ai.hidden){if(s.files){s.files.hidden=true;s.filesToggle.classList.remove('on');}this.refreshAi(s);s.aiInput.focus();}
      else clearTimeout(s.aiPoll);
      this.fit(s);
    }
    buildAssistant(s){
      s.ai=node('aside','ssh-ai');s.ai.hidden=true;s.ai.setAttribute('aria-label','Agent for '+s.info.title);
      const head=node('div','ssh-ai-head');s.aiModel=node('span','ssh-ai-model','Ready');
      s.aiNew=node('button','','New');s.aiNew.title='Start a new conversation for this server';s.aiNew.onclick=()=>this.aiAction(s,'reset');
      const hide=node('button','','×');hide.title='Hide agent';hide.onclick=()=>this.toggleAssistant(s);
      // The settings block folds away (remembered for every session) to leave room for the conversation.
      s.aiSetupToggle=node('button','ssh-ai-setup-toggle','⚙');s.aiSetupToggle.type='button';s.aiSetupToggle.onclick=()=>this.setAiSetupCollapsed(s,!s.aiSetupCollapsed,true);
      head.append(node('b','','Agent'),s.aiModel,s.aiSetupToggle,s.aiNew,hide);
      s.aiSummary=node('button','ssh-ai-summary','');s.aiSummary.type='button';s.aiSummary.title='Show agent settings';s.aiSummary.onclick=()=>this.setAiSetupCollapsed(s,false,true);
      s.aiSetup=node('div','ssh-ai-setup');
      s.aiAgent=node('select');s.aiAgent.setAttribute('aria-label','Agent for '+s.info.title);
      s.aiAgent.onchange=()=>{s.aiWantedModel='';s.aiWantedEffort='';s.aiModelPick.value='';this.renderAiSetup(s);};
      s.aiModelPick=node('select');s.aiModelPick.setAttribute('aria-label','Agent model');
      s.aiModelPick.onchange=()=>this.renderAiReasoning(s,(s.aiState?.agents||[]).find(a=>a.id===s.aiAgent.value));
      s.aiModelsRefresh=node('button','','↻');s.aiModelsRefresh.type='button';s.aiModelsRefresh.title='Refresh available models';s.aiModelsRefresh.setAttribute('aria-label','Refresh available models');s.aiModelsRefresh.onclick=()=>this.loadAiModels(s,true);
      s.aiModelsNote=node('div','muted','');
      const row=node('div','row');row.append(s.aiAgent,s.aiModelPick,s.aiModelsRefresh);
      s.aiEffortPick=node('select');s.aiEffortPick.setAttribute('aria-label','Reasoning effort');
      const effortRow=node('div','row');effortRow.append(node('span','muted','Reasoning'),s.aiEffortPick);
      s.aiEffortNote=node('div','muted','');
      s.aiMode=node('select');s.aiMode.setAttribute('aria-label','Agent execution mode');
      for(const [value,label] of [['act',isLocal(s)?'Auto: act on this computer':'Auto: act on this server'],['guarded','Ask before changes (reads run directly)'],...(isLocal(s)?[]:[['readonly','Read-only on this server (changes are refused)']]),['plan','Plan, then ask for approval'],['discuss','Discuss only (no commands)']]){const o=node('option','',label);o.value=value;s.aiMode.append(o);}
      s.aiDirectory=node('input');s.aiDirectory.value=s.cwd||'~';s.aiDirectory.placeholder='Follow terminal folder';s.aiDirectory.setAttribute('aria-label','Remote working folder');
      const folder=node('div','row'),follow=node('button','','⌂');follow.title='Follow the terminal folder';follow.onclick=()=>{s.aiDirectoryEdited=false;s.aiDirectory.value=s.cwd||s.aiState?.directory||'~';};
      s.aiDirectory.oninput=()=>{s.aiDirectoryEdited=true;};folder.append(s.aiDirectory,follow);
      const scope=node('div','muted',isLocal(s)?`This computer · ${s.info.title} · this terminal only`:`${s.info.target.user?s.info.target.user+'@':''}${s.info.target.host} · this session only`);
      // Sudo mode (like AWX privilege escalation): the Orchestrator runs each server command as root and answers
      // sudo with the session password (or a separate sudo password). Both live in server memory only.
      s.aiSudoRow=node('label','ssh-ai-check');s.aiSudoRow.hidden=isLocal(s);s.aiSudo=node('input');s.aiSudo.type='checkbox';s.aiSudo.setAttribute('aria-label','Run server commands as root with sudo');
      s.aiSudo.onchange=()=>this.renderAiSetup(s);
      s.aiSudoRow.append(s.aiSudo,node('span','','Run as root (sudo)'));
      // One folded "Passwords" section: one password for SSH login and sudo; a separate sudo password only on request.
      s.aiLogin=node('details','ssh-agent-login');s.aiLogin.hidden=isLocal(s);s.aiLoginSummary=node('summary','','Password…');s.aiLogin.append(s.aiLoginSummary);
      const loginForm=node('form'),password=node('input');password.type='password';password.autocomplete='off';password.placeholder='SSH password (also used for sudo)';password.setAttribute('aria-label','Session SSH password');
      s.aiSudoSplit=node('button','link','Sudo uses a different password');s.aiSudoSplit.type='button';
      const sudoInput=node('input');sudoInput.type='password';sudoInput.autocomplete='off';sudoInput.placeholder='Sudo password';sudoInput.hidden=true;sudoInput.setAttribute('aria-label','Sudo password for this session');
      s.aiSudoSplit.onclick=()=>{sudoInput.hidden=false;s.aiSudoSplit.hidden=true;sudoInput.focus();};
      const save=node('button','','Save');save.type='submit';s.aiSudoClear=node('button','link','Forget sudo password');s.aiSudoClear.type='button';
      const buttons=node('div','row');buttons.append(save,s.aiSudoClear);
      loginForm.append(node('div','muted','Only needed if you typed the password in the terminal. Kept in memory for this session; the agent never sees it.'),password,s.aiSudoSplit,sudoInput,buttons);
      const done=(text)=>{password.value=sudoInput.value='';sudoInput.hidden=true;s.aiLogin.open=false;s.aiError.textContent=text;};
      loginForm.onsubmit=async(e)=>{e.preventDefault();if(!password.value&&!sudoInput.value)return;save.disabled=true;
        try{
          if(password.value)await this.api(`ssh/sessions/${s.info.id}/files/login`,'POST',{password:password.value,path:'~'});
          if(sudoInput.value)this.aiRender(s,await this.api(`ssh/sessions/${s.info.id}/agent/sudo-password`,'POST',{password:sudoInput.value}));
          else if(password.value)this.refreshAi(s);
          done('Saved for this session.');
        }catch(err){s.aiError.textContent=err.message;}finally{save.disabled=false;}};
      s.aiSudoClear.onclick=async()=>{s.aiSudoClear.disabled=true;
        try{this.aiRender(s,await this.api(`ssh/sessions/${s.info.id}/agent/sudo-password`,'POST',{password:''}));done('Sudo now uses the SSH password.');}
        catch(err){s.aiError.textContent=err.message;}finally{s.aiSudoClear.disabled=false;}};
      s.aiLogin.append(loginForm);
      s.aiSetup.append(row,s.aiModelsNote,effortRow,s.aiEffortNote,s.aiMode,s.aiSudoRow,folder,scope,s.aiLogin);
      s.aiMode.addEventListener('change',()=>this.renderAiSetup(s));
      s.aiLog=node('div','ssh-ai-log');s.aiLog.setAttribute('aria-live','polite');
      s.aiError=node('div','ssh-ai-error');s.aiError.setAttribute('role','alert');
      const form=node('form','ssh-ai-form');s.aiInput=node('textarea');s.aiInput.rows=2;
      s.aiInput.placeholder=isLocal(s)?'Ask the agent to work in this folder…':`Ask the agent to inspect or change ${s.info.target.host}…`;s.aiInput.setAttribute('aria-label','Message to session agent');
      s.aiSend=node('button','','Send');s.aiSend.type='submit';s.aiSend.disabled=true;s.aiStop=node('button','','Stop');s.aiStop.type='button';s.aiStop.hidden=true;s.aiStop.onclick=()=>this.aiAction(s,'stop');
      form.append(s.aiInput,s.aiStop,s.aiSend);
      s.aiInput.addEventListener('keydown',(e)=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();if(!s.aiSend.disabled)form.requestSubmit();}});
      form.onsubmit=(e)=>{e.preventDefault();this.aiAsk(s,s.aiInput.value);};
      // What goes with the message: files (📎, paste or drop an image), reference folders the agent may read,
      // and earlier tasks to read first. Files go with one message; folders and tasks stay until removed.
      s.aiFiles=[];s.aiFolders=[];s.aiReadFirst=[];
      const fileInput=node('input');fileInput.type='file';fileInput.multiple=true;fileInput.hidden=true;
      fileInput.onchange=()=>{const files=[...fileInput.files];fileInput.value='';this.aiUpload(s,files);};
      const attach=node('button','','📎 File');attach.type='button';attach.title='Attach files or images. You can also paste an image into the message or drop files on it.';attach.onclick=()=>fileInput.click();
      const folderBtn=node('button','','📁 Folder');folderBtn.type='button';folderBtn.title='Add a folder on this computer for the agent to read (it never changes it)';folderBtn.onclick=()=>this.aiAddFolder(s);
      s.aiTaskPick=node('select');s.aiTaskPick.title='Read an earlier task first: the agent gets its session record as background';s.aiTaskPick.setAttribute('aria-label','Read an earlier task first');
      s.aiTaskPick.append(this.aiOption('📖 Read task first…',''));
      s.aiTaskPick.onfocus=()=>this.aiLoadTasks(s);s.aiTaskPick.onpointerdown=()=>this.aiLoadTasks(s);
      s.aiTaskPick.onchange=()=>{const key=s.aiTaskPick.value;s.aiTaskPick.value='';if(!key||s.aiReadFirst.some(t=>t.key===key))return;
        if(s.aiReadFirst.length>=5){s.aiError.textContent='At most 5 earlier tasks';return;}
        s.aiReadFirst.push({key,title:(s.aiTaskList||[]).find(t=>t.key===key)?.title||key});this.renderAiRefs(s);};
      s.aiChips=node('div','ssh-ai-chips');s.aiChips.hidden=true;
      s.aiChips.onclick=(e)=>{const x=e.target.closest('[data-ai-ref-x]');if(!x)return;const [kind,i]=x.dataset.aiRefX.split(':');
        ({file:s.aiFiles,folder:s.aiFolders,task:s.aiReadFirst})[kind].splice(+i,1);this.renderAiRefs(s);};
      const tools=node('div','ssh-ai-tools');tools.append(attach,folderBtn,s.aiTaskPick,fileInput);
      s.aiRefs=node('div','ssh-ai-refs');s.aiRefs.append(tools,s.aiChips);
      s.aiInput.addEventListener('paste',(e)=>{const files=[...(e.clipboardData?.files||[])];if(!files.length)return;e.preventDefault();this.aiUpload(s,files);});
      s.aiInput.addEventListener('dragover',(e)=>{if([...(e.dataTransfer?.types||[])].includes('Files')){e.preventDefault();s.aiInput.classList.add('drop-on');}});
      s.aiInput.addEventListener('dragleave',()=>s.aiInput.classList.remove('drop-on'));
      s.aiInput.addEventListener('drop',(e)=>{s.aiInput.classList.remove('drop-on');const files=[...(e.dataTransfer?.files||[])];if(!files.length)return;e.preventDefault();this.aiUpload(s,files);});
      // Drag the left edge to widen the panel toward the terminal; the width is remembered.
      const grip=node('div','ssh-ai-resize');grip.title='Drag to resize the agent panel';grip.setAttribute('role','separator');grip.setAttribute('aria-orientation','vertical');
      grip.onpointerdown=(e)=>this.resizeAi(s,e);grip.ondblclick=()=>this.setAiWidth(s,0,true);
      s.ai.append(grip,head,s.aiSummary,s.aiSetup,s.aiLog,s.aiError,s.aiRefs,form);s.main.append(s.ai);this.aiIntro(s);
      let width=0,collapsed=false;try{width=+localStorage.getItem('ao.ssh.aiWidth')||0;collapsed=localStorage.getItem('ao.ssh.aiSetupCollapsed')==='1';}catch{}
      this.setAiWidth(s,width);this.setAiSetupCollapsed(s,collapsed);
    }
    setAiSetupCollapsed(s,collapsed,remember=false){
      s.aiSetupCollapsed=!!collapsed;s.aiSetup.hidden=s.aiSetupCollapsed;s.aiSummary.hidden=!s.aiSetupCollapsed;
      s.aiSetupToggle.classList.toggle('on',!s.aiSetupCollapsed);s.aiSetupToggle.title=s.aiSetupCollapsed?'Show agent settings':'Hide agent settings';
      s.aiSetupToggle.setAttribute('aria-expanded',String(!s.aiSetupCollapsed));this.renderAiSummary(s);
      if(remember){try{localStorage.setItem('ao.ssh.aiSetupCollapsed',s.aiSetupCollapsed?'1':'0');}catch{}}
    }
    renderAiSummary(s){
      if(!s.aiSummary)return;
      const agent=s.aiAgent.selectedOptions?.[0]?.textContent||s.aiAgent.value||'Agent',model=s.aiModelPick.value;
      const mode={act:'Auto',guarded:'Ask before changes',readonly:'Read-only',plan:'Plan first',discuss:'Discuss only'}[s.aiMode.value]||s.aiMode.value;
      s.aiSummary.textContent=[agent,model,mode,!isLocal(s)&&s.aiSudo?.checked&&s.aiMode.value!=='discuss'?'root (sudo)':''].filter(Boolean).join(' · ')+'  ▾';
    }
    setAiWidth(s,width,remember=false){
      if(!s.ai.style)return;
      s.ai.style.width=width>0?Math.round(width)+'px':'';
      if(remember){try{if(width>0)localStorage.setItem('ao.ssh.aiWidth',String(Math.round(width)));else localStorage.removeItem('ao.ssh.aiWidth');}catch{}}
      this.fit(s);
    }
    resizeAi(s,e){
      if(e.button!==0)return;e.preventDefault();
      const grip=e.currentTarget,right=s.ai.getBoundingClientRect().right,room=s.main.getBoundingClientRect().width;
      let width=s.ai.getBoundingClientRect().width,frame=0;grip.setPointerCapture?.(e.pointerId);s.ai.classList.add('resizing');
      const move=(ev)=>{width=Math.max(260,Math.min(room-180,right-ev.clientX));if(!frame)frame=requestAnimationFrame(()=>{frame=0;this.setAiWidth(s,width);});};
      const end=()=>{grip.removeEventListener('pointermove',move);grip.removeEventListener('pointerup',end);grip.removeEventListener('pointercancel',end);
        cancelAnimationFrame(frame);s.ai.classList.remove('resizing');this.setAiWidth(s,width,true);};
      grip.addEventListener('pointermove',move);grip.addEventListener('pointerup',end);grip.addEventListener('pointercancel',end);
    }
    aiIntro(s){
      const box=node('div','ssh-ai-empty');box.append(node('div','',isLocal(s)?`Use your configured Claude, Codex or Gemini agent on this computer, in this terminal's folder. This conversation belongs to this terminal. Use Tasks for larger work.`:`Use your configured Claude, Codex or Gemini agent on ${s.info.target.host}. This conversation belongs to this SSH session. Use Tasks for work across servers.`));
      for(const q of isLocal(s)?['Explain the files in this folder','Find what uses the most disk space here','Check why the last command failed']:['Check disk and memory usage','Inspect services and recent errors','Explain the files in this folder']){const b=node('button','',q);b.type='button';b.onclick=()=>this.aiAsk(s,q);box.append(b);}
      s.aiLog.append(box);
    }
    async refreshAi(s){
      if(!s.ai||s.aiFetching||s.ai.hidden||this.destroyed||!this.sessions.has(s.info.id))return;
      clearTimeout(s.aiPoll);s.aiFetching=true;const epoch=s.aiEpoch||0;
      try{const result=await this.api(`ssh/sessions/${s.info.id}/agent`);if(this.sessions.has(s.info.id)&&epoch===(s.aiEpoch||0))this.aiRender(s,result);}
      catch(err){s.aiError.textContent=err.message;}
      finally{s.aiFetching=false;this.scheduleAi(s);}
    }
    scheduleAi(s){
      clearTimeout(s.aiPoll);
      if(!this.destroyed&&this.sessions.has(s.info.id)&&!s.ai.hidden&&(s.aiState?.busy||s.aiBusy))s.aiPoll=setTimeout(()=>this.refreshAi(s),900);
    }
    renderAiModels(s,agent){
      const cached=s.aiModelCatalog?.get(agent?.id),rows=cached?.models||agent?.models||[];
      const models=new Map(rows.filter(m=>m?.id).map(m=>[m.id,m]));
      const configured=cached?.defaultModel??agent?.model??'';
      if(configured&&!models.has(configured))models.set(configured,{id:configured,name:configured});
      const selected=s.aiWantedModel??s.aiModelPick.value??'';
      if(selected&&!models.has(selected))models.set(selected,{id:selected,name:selected,saved:true});
      const defaultName=models.get(configured)?.name||configured;
      const key=JSON.stringify([agent?.id,configured,[...models.values()],selected]);
      if(s.aiModelMenuKey!==key){
        s.aiModelMenuKey=key;s.aiModelPick.replaceChildren();
        const def=node('option','',defaultName?'Default · '+defaultName:'CLI default');def.value='';s.aiModelPick.append(def);
        for(const model of models.values()){const option=node('option','',model.name+(model.saved?' (saved selection)':''));option.value=model.id;s.aiModelPick.append(option);}
        s.aiModelPick.value=selected;
      }
      s.aiWantedModel=undefined;
      this.renderAiReasoning(s,agent);
    }
    renderAiReasoning(s,agent){
      const names={none:'None',minimal:'Minimal',low:'Low (Light)',medium:'Medium',high:'High',xhigh:'Extra high',max:'Max',ultra:'Ultra'};
      const catalog=s.aiModelCatalog?.get(agent?.id),modelId=s.aiModelPick.value||catalog?.defaultModel||agent?.model||catalog?.cliDefaultModel||catalog?.models?.find(m=>m.isDefault)?.id;
      const model=(catalog?.models||agent?.models||[]).find(m=>m.id===modelId),levels=model?.reasoningEfforts||[];
      let selected=s.aiWantedEffort??s.aiEffortPick.value??'';
      if(agent?.id!=='codex'||(Array.isArray(model?.reasoningEfforts)&&!levels.some(e=>e.id===selected)))selected='';
      const configured=catalog?.configuredReasoningEffort,def=configured?`Default (CLI setting: ${names[configured]||configured})`:'Default (CLI/model)';
      const key=JSON.stringify([agent?.id,modelId,levels,configured,selected]);
      if(s.aiEffortMenuKey!==key){
        s.aiEffortMenuKey=key;s.aiEffortPick.replaceChildren();const option=node('option','',agent?.id==='codex'?def:'Not available for this agent');option.value='';s.aiEffortPick.append(option);
        for(const level of levels){const option=node('option','',names[level.id]||level.name||level.id);option.value=level.id;option.title=level.description||'';s.aiEffortPick.append(option);}
        if(selected&&!levels.some(e=>e.id===selected)){const saved=node('option','',(names[selected]||selected)+' (saved selection)');saved.value=selected;s.aiEffortPick.append(saved);}
        s.aiEffortPick.value=selected;
      }
      s.aiWantedEffort=undefined;
      s.aiEffortPick.disabled=agent?.id!=='codex'||!!s.aiBusy||!!s.aiState?.busy||!!s.aiState?.awaitingApproval;
      s.aiEffortNote.textContent=agent?.id==='codex'?'Default follows CLI configuration; otherwise the model default.'+(model?.defaultReasoningEffort?' Model default: '+(names[model.defaultReasoningEffort]||model.defaultReasoningEffort)+'.':''):'Reasoning selection is not exposed for this agent here.';
    }
    async loadAiModels(s,refresh=false){
      const id=s.aiAgent.value;if(!id||!this.sessions.has(s.info.id))return;
      s.aiModelCatalog ||= new Map();s.aiModelRequests ||= new Set();
      if(s.aiModelRequests.has(id)||(!refresh&&s.aiModelCatalog.has(id)))return;
      s.aiModelRequests.add(id);s.aiModelsRefresh.disabled=true;s.aiModelsNote.textContent='Loading models…';
      try{
        const result=await this.api(`agents/${encodeURIComponent(id)}/models${refresh?'?refresh=1':''}`);
        s.aiModelCatalog.set(id,result);
        if(this.sessions.has(s.info.id)&&s.aiAgent.value===id){
          this.renderAiModels(s,(s.aiState?.agents||[]).find(a=>a.id===id));
          s.aiModelsNote.textContent=result.models?.length?'':'The agent default is available; no additional models were reported.';
        }
      }catch(err){if(s.aiAgent.value===id)s.aiModelsNote.textContent='Could not load model choices. Current selection kept; try Refresh.';}
      finally{
        s.aiModelRequests.delete(id);
        if(this.sessions.has(s.info.id))s.aiModelsRefresh.disabled=!!s.aiBusy||!!s.aiState?.busy||!!s.aiState?.awaitingApproval||s.aiModelRequests.has(s.aiAgent.value);
      }
    }
    renderAiSetup(s){
      const state=s.aiState||{},busy=!!state.busy||!!s.aiBusy,waiting=!!state.awaitingApproval;
      const agents=state.agents||[],key=JSON.stringify(agents);
      if(s.aiAgentKey!==key){
        s.aiAgentKey=key;const selected=s.aiAgent.value;s.aiAgent.replaceChildren();
        for(const a of agents){const o=node('option','',a.name+(a.installed?'':' — not installed'));o.value=a.id;o.disabled=!a.installed;s.aiAgent.append(o);}
        s.aiAgent.value=selected||state.settings?.agent||agents.find(a=>a.installed&&a.id==='codex')?.id||agents.find(a=>a.installed)?.id||'';
      }
      if(!s.aiConfigured&&state.agents){s.aiConfigured=true;s.aiWantedModel=state.settings?.model||'';s.aiWantedEffort=state.settings?.reasoningEffort||'';s.aiMode.value=state.settings?.mode||'guarded';s.aiSudo.checked=!!state.settings?.sudo;}
      s.aiSudo.disabled=busy||waiting||s.aiMode.value==='discuss';
      s.aiSudoRow.title=s.aiMode.value==='discuss'?'Discuss only runs no commands.':'Every server command runs as root. sudo gets the SSH password (saved login or the one set under Password); without one, sudo must allow this user without a password.';
      const sudoOn=!!s.aiSudo.checked&&s.aiMode.value!=='discuss';
      s.aiSudoClear.hidden=!state.sudoPasswordSet;s.aiSudoSplit.hidden=!sudoOn||!!state.sudoPasswordSet;
      s.aiLoginSummary.textContent=['Password',state.passwordSet?'set for this session':'',sudoOn&&state.sudoPasswordSet?'separate sudo password':''].filter(Boolean).join(' · ')+'…';
      const agent=agents.find(a=>a.id===s.aiAgent.value);this.renderAiModels(s,agent);
      if(agent&&s.aiModelAgent!==agent.id){s.aiModelAgent=agent.id;s.aiModelsNote.textContent='';this.loadAiModels(s);}
      if(!s.aiDirectoryEdited)s.aiDirectory.value=s.cwd||state.directory||'~';
      for(const field of [s.aiAgent,s.aiModelPick,s.aiMode,s.aiDirectory])field.disabled=busy||waiting;
      s.aiModelsRefresh.disabled=busy||waiting||!agent||!!s.aiModelRequests?.has(agent.id);
      s.aiNew.disabled=busy||waiting;s.aiSend.disabled=busy||waiting||!state.available||!agent?.installed;
      s.aiStop.hidden=!state.busy;s.aiStop.disabled=!!s.aiBusy;
      s.aiModel.textContent=busy?'Working…':waiting?'Review plan':state.available?'Ready':(isLocal(s)?'Terminal ended':'SSH disconnected · ↻ Reconnect to continue');
      this.renderAiSummary(s);
    }
    aiText(text){
      const box=node('div','ssh-ai-msg bot');
      String(text).split(/```[a-z]*\n?/).forEach((part,i)=>{if(!part)return;if(i%2)box.append(node('pre','',part.replace(/\n$/,'')));else box.append(document.createTextNode(part));});
      return box;
    }
    aiRender(s,result){
      s.aiState=result;this.renderAiSetup(s);
      const key=JSON.stringify([result.turns,result.busy,result.awaitingApproval]);if(s.aiRenderKey===key)return;s.aiRenderKey=key;
      const atBottom=s.aiLog.scrollHeight-s.aiLog.scrollTop-s.aiLog.clientHeight<60;s.aiLog.replaceChildren();
      if(!result.turns?.length)this.aiIntro(s);
      for(const turn of result.turns||[]){
        const parts=window.AOAttached?.split(turn.question)||{text:turn.question,files:[]};
        s.aiLog.append(node('div','ssh-ai-msg user',parts.text));
        if(parts.files.length){const g=node('div');g.innerHTML=window.AOAttached.html(parts.files,turn.id);if(g.firstElementChild)s.aiLog.append(g.firstElementChild);}
        s.aiLog.append(node('div','ssh-ai-note',`${turn.agent}${turn.model?' · '+turn.model:''}${turn.reasoningEffort?' · reasoning: '+turn.reasoningEffort:''}${turn.directory?' · '+turn.directory:''}${turn.asRoot?' · as root (sudo)':''}${turn.folders?.length?' · folders: '+turn.folders.join(', '):''}${turn.readFirst?.length?` · read first: ${turn.readFirst.length} task${turn.readFirst.length>1?'s':''}`:''}`));
        if(turn.activity?.length){const activity=node('details','ssh-ai-cmd');activity.open=turn.status==='running';activity.append(node('summary','','Activity'));
          for(const event of turn.activity)activity.append(node('pre','',event.title+(event.detail?'\n'+event.detail:'')));s.aiLog.append(activity);}
        if(turn.output)s.aiLog.append(this.aiText(turn.output));
        if(turn.status==='running')s.aiLog.append(node('div','ssh-ai-note','Agent is working on this server…'));
        else if(turn.dismissed)s.aiLog.append(node('div','ssh-ai-note','Stopped / plan skipped.'));
        else if(turn.status!=='done')s.aiLog.append(node('div','ssh-ai-error',turn.error||`Agent ${turn.status}.`));
        if(turn.awaitingApproval){const card=node('div','ssh-ai-pending');card.append(node('b','','Review the plan above'));
          const row=node('div','row'),run=node('button','run','Approve and run'),skip=node('button','','Skip');run.type=skip.type='button';
          run.onclick=()=>this.aiAction(s,'approve',turn.id);skip.onclick=()=>this.aiAction(s,'stop',turn.id);row.append(run,skip);card.append(row);s.aiLog.append(card);}
      }
      if(atBottom||result.busy)s.aiLog.scrollTop=s.aiLog.scrollHeight;
    }
    async aiAction(s,action,runId=s.aiState?.runId){
      if(s.aiBusy)return;s.aiEpoch=(s.aiEpoch||0)+1;s.aiBusy=true;s.aiError.textContent='';this.renderAiSetup(s);
      try{const path=`ssh/sessions/${s.info.id}/agent`;const result=await this.api(action==='reset'?path:path+'/'+action,action==='reset'?'DELETE':'POST',action==='reset'?undefined:{runId});
        if(action==='reset'){s.aiFiles=[];s.aiFolders=[];s.aiReadFirst=[];this.renderAiRefs(s);}this.aiRender(s,result);}
      catch(err){s.aiError.textContent=err.message;}
      finally{s.aiBusy=false;this.renderAiSetup(s);this.scheduleAi(s);}
    }
    aiOption(text,value){const o=node('option','',text);o.value=value;return o;}
    async aiUpload(s,files){
      if(!window.AOAttached){s.aiError.textContent='Attachments are not available on this page.';return;}
      s.aiUploading=true;this.renderAiRefs(s);
      try{
        for(const file of files){
          if(s.aiFiles.length>=20){s.aiError.textContent='At most 20 attachments per message';break;}
          try{s.aiFiles.push(await window.AOAttached.upload(file));s.aiError.textContent='';}catch(err){s.aiError.textContent=err.message;}
          this.renderAiRefs(s);
        }
      }finally{s.aiUploading=false;this.renderAiRefs(s);}
    }
    async aiAddFolder(s){
      try{
        const w=await window.AOAttached?.folder();if(!w)return;
        if(!s.aiFolders.some(x=>x.id===w.id)){if(s.aiFolders.length>=10){s.aiError.textContent='At most 10 reference folders';return;}s.aiFolders.push(w);}
        this.renderAiRefs(s);
      }catch(err){s.aiError.textContent=err.message;}
    }
    async aiLoadTasks(s){
      if(s.aiTasksLoading||!window.AOAttached||Date.now()-(s.aiTasksAt||0)<5000)return;s.aiTasksLoading=true;
      try{
        const list=await window.AOAttached.tasks();s.aiTaskList=list;s.aiTasksAt=Date.now();
        s.aiTaskPick.replaceChildren(this.aiOption(list.length?'📖 Read task first…':'No earlier tasks yet',''));
        for(const t of list)if(!s.aiReadFirst.some(x=>x.key===t.key))s.aiTaskPick.append(this.aiOption(`${t.title.slice(0,80)} — ${t.when}${t.summary?'':' · no summary yet'}`,t.key));
      }catch{}finally{s.aiTasksLoading=false;}
    }
    renderAiRefs(s){
      if(!s.aiChips)return;s.aiChips.replaceChildren();
      const chip=(kind,i,label,title,img)=>{const c=node('span','ssh-ai-chip '+kind);c.title=title;
        if(img){const im=node('img');im.src=img;im.alt='';c.append(im);}
        c.append(node('span','',label));const x=node('button','link','×');x.type='button';x.dataset.aiRefX=kind+':'+i;x.setAttribute('aria-label','Remove '+label);c.append(x);s.aiChips.append(c);};
      s.aiFiles.forEach((f,i)=>chip('file',i,f.name,f.path,f.preview||''));
      s.aiFolders.forEach((f,i)=>chip('folder',i,'📁 '+f.label,f.path+' · read-only'));
      s.aiReadFirst.forEach((t,i)=>chip('task',i,'📖 '+t.title.slice(0,50),'Read first: '+t.title));
      if(s.aiUploading)s.aiChips.append(node('span','ssh-ai-note','Uploading…'));
      s.aiChips.hidden=!s.aiChips.childElementCount;
    }
    async aiAsk(s,question){
      const q=String(question||'').trim();if((!q&&!s.aiFiles?.length)||s.aiUploading||s.aiBusy||!s.aiState?.available||s.aiState.busy||s.aiState.awaitingApproval)return;
      const sent=s.aiFiles.slice();
      s.aiEpoch=(s.aiEpoch||0)+1;s.aiBusy=true;s.aiError.textContent='';this.renderAiSetup(s);
      try{const result=await this.api(`ssh/sessions/${s.info.id}/agent`,'POST',{question:q,agent:s.aiAgent.value,model:s.aiModelPick.value,reasoningEffort:s.aiEffortPick.value,mode:s.aiMode.value,directory:s.aiDirectory.value||'~',...(isLocal(s)?{}:{sudo:!!s.aiSudo.checked}),
          attachments:sent.map(f=>f.path),workspaces:s.aiFolders.map(f=>({id:f.id})),syncFrom:s.aiReadFirst.map(t=>t.key)});
        if(s.aiInput.value.trim()===q)s.aiInput.value='';s.aiFiles=s.aiFiles.filter(f=>!sent.includes(f));this.renderAiRefs(s);this.aiRender(s,result);}
      catch(err){s.aiError.textContent=err.message;}
      finally{s.aiBusy=false;this.renderAiSetup(s);this.scheduleAi(s);}
    }
    readySessions(){return [...this.sessions.values()].filter(s=>!s.closed&&s.socket?.readyState===WebSocket.OPEN);}
    selectBroadcastTargets(ids){
      this.broadcastReason=this.broadcastEnabled?'Recipients changed. Start broadcast again when ready.':'';
      this.broadcastEnabled=false;
      this.broadcastTargets=new Set(ids.filter(id=>this.sessions.has(id)));this.renderBroadcast();
    }
    startBroadcast(){
      const targets=[...this.broadcastTargets].map(id=>this.sessions.get(id));
      if(targets.length<2||targets.some(s=>!s||s.closed||s.socket?.readyState!==WebSocket.OPEN)){
        this.broadcastReason='Select at least two connected sessions.';this.renderBroadcast();return false;
      }
      this.broadcastEnabled=true;this.broadcastReason='';this.renderBroadcast();return true;
    }
    stopBroadcast(reason='') {this.broadcastEnabled=false;this.broadcastReason=reason;this.renderBroadcast();}
    inputTargets(source,fromUser=true){
      if(!fromUser||!this.broadcastEnabled||!this.broadcastTargets.has(source.info.id))return [source];
      const targets=[...this.broadcastTargets].map(id=>this.sessions.get(id));
      if(targets.some(s=>!s||s.closed||s.socket?.readyState!==WebSocket.OPEN)){
        this.stopBroadcast('A selected session is unavailable. Input was not sent; broadcast stopped.');return [];
      }
      return targets;
    }
    sendInput(s,text,fromUser=false) {
      if(!text)return;
      // Login answers are not shell input: entering a password must not disable the cwd hook.
      if(fromUser&&!this.atLoginPrompt(s))s.userTyped=true;
      for(const target of this.inputTargets(s,fromUser))this.sendLocalInput(target,text);
    }
    sendLocalInput(s,text) {
      if(s.closed)return;
      if(s.socket?.readyState!==WebSocket.OPEN){this.notify('The terminal is reconnecting. Input was not sent.');return;}
      for(let i=0;i<text.length;){
        let end=Math.min(i+4096,text.length);
        const last=text.charCodeAt(end-1);if(end<text.length&&last>=0xd800&&last<=0xdbff)end--;
        s.socket.send(JSON.stringify({type:'input',data:text.slice(i,end)}));i=end;
      }
    }
    fit(s){if(s.panel.offsetWidth&&s.panel.offsetHeight){try{s.fit.fit();}catch{}}}
    activate(id,focus=true) {
      const old=this.active;this.active=id;
      if(!this.visible.includes(id)){const slot=Math.max(0,this.visible.indexOf(old));this.visible[slot]=id;}
      this.arrange();if(focus)this.sessions.get(id)?.term.focus();
    }
    arrange() {
      for(const [id,sp] of this._spaces||[])if(id!==(this._space||'main'))for(const o of sp.sessions.values())o.panel.style.display='none';
      const cap=capacity[this.layout];this.visible=this.visible.filter((id)=>this.sessions.has(id)).slice(0,cap);
      if(this.active&&!this.visible.includes(this.active))this.visible.unshift(this.active);
      this.visible=this.visible.slice(0,cap);
      for(const id of this.sessions.keys())if(this.visible.length<cap&&!this.visible.includes(id))this.visible.push(id);
      // Panes fill the space: one session is always full size, two in a grid become columns,
      // three in a grid give the last one the full bottom row. No empty placeholder panes.
      const shown=this.visible.length;
      const family=['grid','grid6','grid8'].includes(this.layout);
      // Grids shrink to what is shown: 2 → columns, 3–4 → 2×2, 5–8 → two rows of ⌈n/2⌉ (last pane widens).
      const layout=shown<=1?'single':family&&shown===2?'columns':family&&shown<=4?'grid':this.layout;
      const wide=['grid6','grid8'].includes(layout)&&window.innerWidth>760, cols=wide?Math.ceil(shown/2):2;
      const panels=$('sshPanels');
      panels.dataset.layout=layout;
      const weights=wide&&this.colWeights?.[layout+':'+cols];
      panels.style.gridTemplateColumns=wide?(weights?weights.map(x=>`minmax(0,${x}fr)`).join(' '):`repeat(${cols},minmax(0,1fr))`):'';
      panels.style.gridTemplateRows=wide?'repeat(2,minmax(0,1fr))':'';
      panels.style.setProperty('--pane-count',Math.max(shown,1));
      for(const el of panels.querySelectorAll('.ssh-panel-placeholder'))el.remove();
      for(const [id,s] of this.sessions){s.panel.style.display=this.visible.includes(id)?'flex':'none';s.panel.classList.toggle('active',id===this.active);}
      // Explicit grid placement keeps each terminal mounted when panels change.
      const area=(i)=>window.innerWidth<=760&&layout!=='single'?`${i+1} / 1`
        :wide?(()=>{const r=Math.floor(i/cols)+1,c=i%cols+1;return i===shown-1&&c<cols?`${r} / ${c} / ${r+1} / ${cols+1}`:`${r} / ${c}`;})()
        :layout==='grid'?(shown===3&&i===2?'2 / 1 / 3 / 3':`${Math.floor(i/2)+1} / ${i%2+1}`)
        :layout==='rows'?`${i+1} / 1`:`1 / ${i+1}`;
      this.visible.forEach((id,i)=>{const s=this.sessions.get(id);s.panel.style.order=i;s.panel.style.gridArea=area(i);});
      const narrow=window.innerWidth<=760&&layout!=='single';
      this.paneColumns=new Map(this.visible.map((id,i)=>[id,narrow||['single','rows'].includes(layout)?{col:0,cols:1}
        :wide?{col:i%cols,cols,wide:true}
        :layout==='grid'?{col:i%2,cols:2,span:shown===3&&i===2}:{col:i,cols:2}]));
      $('sshEmpty').style.display=this.sessions.size?'none':'flex';
      $('sshTabs').classList.toggle('all-visible',this.sessions.size>0&&shown===this.sessions.size);
      $('sshSplitX').hidden=!['columns','grid'].includes(layout)||!this.sessions.size;
      $('sshSplitY').hidden=!['rows','grid'].includes(layout)||!this.sessions.size;
      this.renderTabs();requestAnimationFrame(()=>{for(const s of this.sessions.values())this.fit(s);});
    }
    renderTabs() {
      $('sshTabs').replaceChildren();
      if(!this.sessions.size)$('sshTabs').append(node('span','ssh-tabs-empty','NO ACTIVE SESSIONS'));
      for(const [id,s] of this.sessions){
        const tab=node('button','ssh-tab'+(id===this.active?' active':''));tab.dataset.session=id;tab.setAttribute('role','tab');tab.setAttribute('aria-selected',id===this.active?'true':'false');
        tab.append(node('span','ssh-tab-dot '+s.info.status),node('span','ssh-tab-label',s.info.title));
        const close=node('span','ssh-tab-close','×');close.title='Disconnect and close';close.onclick=(e)=>{e.stopPropagation();this.close(id);};tab.append(close);tab.onclick=()=>this.activate(id);$('sshTabs').append(tab);
      }
      const live=[...this.sessions.values()].filter((s)=>!s.closed).length;
      $('sshSessionCount').textContent=`${live} live · ${this.sessions.size} sessions`;
      const s=this.sessions.get(this.active);$('sshActiveTarget').textContent=!s?'Select a host or a local shell to begin':isLocal(s)?`${s.info.title} · this computer · ${s.cwd||''} · ${s.term.cols}×${s.term.rows}`:`${s.info.target.user||'default user'}@${s.info.target.host}:${s.info.target.port||22} · ${s.term.cols}×${s.term.rows}`;
      this.renderBroadcast();
    }
    renderBroadcast(){
      for(const id of this.broadcastTargets)if(!this.sessions.has(id))this.broadcastTargets.delete(id);
      const selected=[...this.broadcastTargets].map(id=>this.sessions.get(id));
      if(this.broadcastEnabled&&selected.some(s=>s.closed||s.socket?.readyState!==WebSocket.OPEN)){
        this.broadcastEnabled=false;this.broadcastReason='A selected session disconnected. Broadcast stopped.';
      }
      if(this.broadcastEnabled&&selected.length<2){this.broadcastEnabled=false;this.broadcastReason='Broadcast stopped. Select at least two connected sessions.';}
      const toggle=$('sshBroadcastToggle');toggle.textContent=this.broadcastEnabled?`Broadcast: ${selected.length}`:'Broadcast';
      toggle.setAttribute('aria-pressed',String(this.broadcastEnabled));toggle.setAttribute('aria-expanded',String(!$('sshBroadcastBar').hidden));
      $('sshBroadcastStatus').textContent=this.broadcastEnabled?`BROADCAST ON · ${selected.length} sessions`:this.broadcastReason||`Broadcast is off · ${selected.length} selected`;
      $('sshBroadcastStart').textContent=this.broadcastEnabled?'Stop broadcast':'Start broadcast';
      $('sshBroadcastStart').disabled=!this.broadcastEnabled&&(selected.length<2||selected.some(s=>s.closed||s.socket?.readyState!==WebSocket.OPEN));
      const list=$('sshBroadcastTargets');
      // Keep focused checkboxes mounted while sockets and terminal tabs update.
      const key=JSON.stringify([...this.sessions].map(([id,s])=>[id,s.info.title,s.closed,s.socket?.readyState,this.broadcastTargets.has(id)]));
      if(this.broadcastRenderKey!==key){
        const focused=document.activeElement?.dataset.broadcastSession;
        this.broadcastRenderKey=key;list.replaceChildren();
        for(const [id,s] of this.sessions){
          const label=node('label'),input=node('input');input.type='checkbox';input.dataset.broadcastSession=id;
          input.checked=this.broadcastTargets.has(id);input.disabled=s.closed||s.socket?.readyState!==WebSocket.OPEN;
          label.append(input,node('span','',s.info.title+(input.disabled?' (offline)':'')));list.append(label);
          if(focused===id&&!input.disabled)input.focus();
        }
        if(!this.sessions.size)list.append(node('span','','Connect at least two SSH sessions to broadcast input.'));
      }
      for(const [id,s] of this.sessions)s.panel.classList.toggle('broadcast-target',this.broadcastEnabled&&this.broadcastTargets.has(id));
      for(const tab of $('sshTabs').querySelectorAll('.ssh-tab')){
        const id=tab.dataset.session;const on=this.broadcastEnabled&&this.broadcastTargets.has(id);tab.classList.toggle('broadcast-target',on);
        tab.querySelector('.ssh-tab-broadcast')?.remove();if(on)tab.append(node('span','ssh-tab-broadcast','SYNC'));
      }
    }
    async copy(s,clear=false) {
      const text=s.term.getSelection();if(!text){this.notify('Select terminal text, then copy.');return;}
      if(clear)s.term.clearSelection();
      try{await navigator.clipboard.writeText(text);this.notify('Copied selection.');}catch{this.notify('The browser refused clipboard access. Allow clipboard for this page, or select the text and use the browser\'s Copy.');}
      s.term.focus();
    }
    // Copy on select (PuTTY style): releasing the left button after selecting copies at once; the
    // selection stays highlighted. Shows "Copied" briefly in the pane header instead of a toast.
    async copyOnSelect(s){
      const text=s.term.getSelection();if(!text)return;
      try{await navigator.clipboard.writeText(text);}catch{return;}
      const prev=s.state.textContent;if(prev==='Copied')return;
      s.state.textContent='Copied';clearTimeout(s.flashTimer);
      s.flashTimer=setTimeout(()=>{if(s.state.textContent==='Copied')s.state.textContent=prev;},900);
    }
    async readClipboard(s){try{this.paste(s,await navigator.clipboard.readText());}catch{this.pasteTarget=s.info.id;$('sshPasteText').value='';$('sshPasteDialog').showModal();$('sshPasteText').focus();}}
    paste(s,text){
      if(!text)return;
      // Let each terminal encode its own bracketed-paste mode exactly once.
      for(const target of this.inputTargets(s)){
        target.directInput=true;try{target.term.paste(text);}finally{target.directInput=false;}
      }
      s.term.focus();
    }
    // Right-click menu on a terminal: copy the selection, paste, select all.
    openMenu(x,y,fill,onEscape){
      this.hideMenu();
      const menu=node('div','ssh-menu');menu.setAttribute('role','menu');
      const item=(label,keys,enabled,fn)=>{const b=node('button','',label);b.type='button';b.setAttribute('role','menuitem');b.disabled=!enabled;if(keys)b.append(node('kbd','',keys));b.onclick=()=>{this.hideMenu();fn();};menu.append(b);return b;};
      fill(item,menu);
      (document.fullscreenElement||document.body).append(menu);
      const r=menu.getBoundingClientRect();
      const z=zoom();menu.style.left=Math.max(4,Math.min(x,window.innerWidth-r.width-4))/z+'px';menu.style.top=Math.max(4,Math.min(y,window.innerHeight-r.height-4))/z+'px';
      const close=(e)=>{if(e.type==='keydown'&&e.key!=='Escape')return;if((e.type==='pointerdown'||e.type==='wheel')&&menu.contains(e.target))return;this.hideMenu();if(e.type==='keydown')onEscape?.();};
      this.menuClose=close;for(const t of ['pointerdown','keydown','wheel'])window.addEventListener(t,close,true);window.addEventListener('blur',close);
      menu.querySelector('input, button:not(:disabled)')?.focus();
    }
    // Toolbar "+ New": a shell on this computer, a saved SSH host, or a new host.
    showNewMenu(anchor){
      this.showHostPicker(anchor,{onPick:(h)=>h.local?this.openLocal(h.shell):this.open(hostTarget(h)).catch(e=>this.notify(e.message))});
    }
    // Host picker shared by "+ New", the pane title and the pane "+": a search box, local shells, then SSH hosts
    // under their group (PROD / WEB...). Every word typed must match the name, address, user or group.
    showHostPicker(anchor,{onPick,extra=[]}){
      const r=anchor.getBoundingClientRect();
      this.openMenu(r.left,r.bottom+4,(item,menu)=>{
        menu.classList.add('ssh-menu-new','ssh-picker');
        const search=node('input','ssh-picker-search');search.type='search';search.placeholder='Search host, group, user…';search.autocomplete='off';search.spellcheck=false;search.setAttribute('aria-label','Search hosts');
        const list=node('div','ssh-menu-scroll ssh-picker-list');menu.append(search,list);
        const shells=(this.shells||[]).map(sh=>({local:true,shell:sh.id,label:sh.label})),hosts=this.hosts()||[];
        const render=()=>{
          const terms=search.value.trim().toLowerCase().split(/\s+/).filter(Boolean),hit=(text)=>terms.every(t=>text.toLowerCase().includes(t));
          const add=(text,keys,fn)=>{const b=node('button','',text);b.type='button';b.setAttribute('role','menuitem');if(keys)b.append(node('kbd','',keys));b.onclick=()=>{this.hideMenu();fn();};list.append(b);};
          list.replaceChildren();
          for(const x of extra)if(hit(x.label))add(x.label,'',x.run);
          const local=shells.filter(h=>hit(h.label+' local this computer'));
          if(local.length){list.append(node('div','ssh-menu-label','This computer'));for(const h of local)add(h.label,'',()=>onPick(h));}
          const groups=new Map();
          for(const h of hosts){const g=h.group||'';if(!hit([hostLabel(h),h.name,h.host,h.user,groupText(g),...(h.also||[])].join(' ')))continue;if(!groups.has(g))groups.set(g,[]);groups.get(g).push(h);}
          const order=[...groups.keys()].sort((a,b)=>(a==='')-(b==='')||a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'}));
          for(const g of order){
            list.append(node('div','ssh-menu-label',g?groupText(g):order.length>1?'Ungrouped':'SSH hosts'));
            for(const h of groups.get(g))add(hostLabel(h),`${h.user||''}${h.user?'@':''}${h.host}`,()=>onPick(h));
          }
          if(!list.querySelector('button'))list.append(node('div','ssh-menu-note',terms.length?'No host matches your search.':'No hosts yet.'));
        };
        render();search.oninput=render;
        // Down arrow from the box walks the list, Enter opens the first match; typing in the list returns to the box.
        search.onkeydown=(e)=>{
          if(e.key==='ArrowDown'){e.preventDefault();list.querySelector('button')?.focus();}
          else if(e.key==='Enter'&&!e.isComposing){e.preventDefault();list.querySelector('button')?.click();}
        };
        list.onkeydown=(e)=>{
          if(e.key==='ArrowDown'||e.key==='ArrowUp'){
            e.preventDefault();const items=[...list.querySelectorAll('button')],i=items.indexOf(document.activeElement);
            if(e.key==='ArrowUp'&&i<=0)search.focus();else items[Math.max(0,Math.min(items.length-1,i+(e.key==='ArrowDown'?1:-1)))]?.focus();
          }else if(e.key.length===1&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&e.key!==' ')search.focus();
        };
        menu.append(node('hr'));item('Add SSH host…','',true,()=>$('btnSshAdd')?.click());
      },()=>anchor.focus());
    }
    showMenu(s,x,y){
      this.openMenu(x,y,(item,menu)=>{
      const selected=s.term.hasSelection();
      item('Copy','Ctrl+Shift+C',selected,()=>this.copy(s,true));
      item('Paste','Ctrl+Shift+V',!s.closed,()=>this.readClipboard(s));
      menu.append(node('hr'));
      item('Select all','',true,()=>{s.term.selectAll();s.term.focus();});
      item('Clear selection','',selected,()=>{s.term.clearSelection();s.term.focus();});
      },()=>s.term.focus());
    }
    hideMenu(){
      document.querySelectorAll('.ssh-menu').forEach((m)=>m.remove());
      if(this.menuClose){for(const t of ['pointerdown','keydown','wheel'])window.removeEventListener(t,this.menuClose,true);window.removeEventListener('blur',this.menuClose);this.menuClose=null;}
    }
    zoom(s,delta){s.fontSize=Math.max(10,Math.min(29,s.fontSize+delta));s.term.options.fontSize=termFont(s.fontSize);this.fit(s);}
    // Duplicate this session's host into a pane beside it (like a terminal's split).
    async split(s){
      if(s.splitting)return;s.splitting=true;
      try{
        const before=this.visible.filter(id=>id!==s.info.id);
        // The new pane starts in this pane's current folder (the server knows it from the shell's own reports).
        const id=await this.open({...s.info.target,label:s.info.title,from:s.info.id});
        if(capacity[this.layout]<2){this.layout='columns';$('sshLayout').value=this.layout;try{localStorage.setItem('ao.ssh.layout',this.layout);}catch{}}
        this.visible=[s.info.id,id,...before.filter(x=>x!==id)].slice(0,capacity[this.layout]);
        this.activate(id);
      }catch(e){this.notify(e.message);}
      finally{s.splitting=false;}
    }
    fillHostPick(s){
      s.hostPick.textContent=s.local?`${s.info.title} · local shell`:s.info.title;
      s.hostPick.title=isLocal(s)?`${s.info.title} on this computer · click to switch this pane to another shell or host`:`${s.info.target.user||''}@${s.info.target.host}:${s.info.target.port||22} · click to switch this pane to another host`;
    }
    refreshHosts(){for(const s of this.allSessions())this.fillHostPick(s);}
    // Open a host in a new pane directly right of s (and right of it in the tab order).
    async openBeside(s,target){
      if(s.opening)return;s.opening=true;
      try{
        const id=await this.open(target.local?{local:true,shell:target.shell}:{name:target.name||'',host:target.host,user:target.user||'',port:target.port||'',label:target.label||target.saved?.label||target.name||undefined});
        const entries=[...this.sessions].filter(([k])=>k!==id),at=entries.findIndex(([k])=>k===s.info.id);
        entries.splice(at+1,0,[id,this.sessions.get(id)]);this.sessions=new Map(entries);
        const panes=this.visible.filter(x=>x!==id&&this.sessions.has(x));
        if(!panes.includes(s.info.id))panes.unshift(s.info.id);
        panes.splice(panes.indexOf(s.info.id)+1,0,id);
        if(panes.length>capacity[this.layout]){
          const bigger=['single','rows'].includes(this.layout)&&panes.length===2?'columns':growth.find(l=>capacity[l]>=panes.length);
          if(bigger){this.layout=bigger;$('sshLayout').value=bigger;try{localStorage.setItem('ao.ssh.layout',bigger);}catch{}}
        }
        // Keep this pane and the new one on screen; drop panes from the far end if the layout is full.
        while(panes.length>capacity[this.layout]){const drop=panes.findLastIndex(x=>x!==id&&x!==s.info.id);panes.splice(drop,1);}
        this.visible=panes;this.activate(id);
      }catch(e){this.notify(e.message);}
      finally{s.opening=false;}
    }
    // Alt+←/→ (fullscreen): swap the focused pane with its neighbour.
    moveActive(dir){
      const i=this.visible.indexOf(this.active),j=i+dir;
      if(i<0||j<0||j>=this.visible.length){this.notify(dir<0?'This pane is already the first one.':'This pane is already the last one.');return;}
      const v=[...this.visible];[v[i],v[j]]=[v[j],v[i]];this.visible=v;
      const ids=[...this.sessions.keys()],a=ids.indexOf(v[j]),b=ids.indexOf(v[i]);
      if(a>=0&&b>=0){[ids[a],ids[b]]=[ids[b],ids[a]];this.sessions=new Map(ids.map(id=>[id,this.sessions.get(id)]));}
      this.arrange();this.sessions.get(this.active)?.term.focus();
    }
    // Shift+←/→ (fullscreen): widen or narrow the focused pane's column; the other columns give or take the space.
    resizeActive(dir){
      const place=this.paneColumns?.get(this.active);
      if(!place||place.cols<2){this.notify('This layout has a single column. Choose Split columns or a grid to resize panes sideways.');return;}
      if(place.span){this.notify('This pane already spans the full width.');return;}
      const panels=$('sshPanels');
      if(place.cols===2&&!place.wide){
        const cur=parseFloat(panels.style.getPropertyValue('--split-x'))||50;
        panels.style.setProperty('--split-x',Math.max(15,Math.min(85,cur+(place.col===0?dir:-dir)*5))+'%');
      }else{
        const key=this.layout+':'+place.cols,w=(this.colWeights||={})[key]||=Array(place.cols).fill(1);
        w[place.col]=Math.max(.3,Math.min(4,w[place.col]+dir*.25));
        this.arrange();
      }
      requestAnimationFrame(()=>{for(const x of this.sessions.values())this.fit(x);});
    }
    // After SSH ends the pane runs a local shell: Files and Ask belong to the server, so pause them.
    markLocal(s){
      for(const b of [s.filesToggle,s.aiToggle]){b.disabled=!!s.local;b.title=s.local?'Not available in the local shell. Switch the pane to a host first.':b===s.filesToggle?'Browse, download and upload files on this server':'Ask your subscription agent about this SSH session';}
      if(s.local){if(s.files&&!s.files.hidden)this.toggleFiles(s);if(s.ai&&!s.ai.hidden)this.toggleAssistant(s);}
      this.fillHostPick(s);
    }
    // Switch this pane to another host: a new session takes its place and the old one closes.
    async switchHost(s,h){
      if(s.reconnecting)return;s.reconnecting=true;
      try{
        const id=await this.open(h.local?{local:true,shell:h.shell,cols:s.term.cols,rows:s.term.rows}:{name:h.name||'',host:h.host,user:h.user||'',port:h.port||'',label:h.label||h.saved?.label||h.name||undefined,cols:s.term.cols,rows:s.term.rows},{replace:s.info.id});
        await this.close(s.info.id,false);this.activate(id);
      }catch(e){s.reconnecting=false;this.notify(e.message);}
    }
    async reconnect(s){
      if(s.reconnecting)return;s.reconnecting=true;
      try{
        if(s.closed)s.term.writeln('\x1b[90mConnecting again…\x1b[0m');
        const id=await this.open({...s.info.target,label:s.info.title,cols:s.term.cols,rows:s.term.rows,from:s.info.id},{replace:s.info.id});
        const next=this.sessions.get(id);
        if(next&&next.aiChips){next.aiFolders=[...(s.aiFolders||[])];next.aiReadFirst=[...(s.aiReadFirst||[])];this.renderAiRefs(next);if(s.ai&&!s.ai.hidden&&next.ai?.hidden)this.toggleAssistant(next);}
        await this.close(s.info.id,false);this.activate(id);
      }catch(e){s.reconnecting=false;this.notify(e.message);}
    }
    // Ctrl+T: a new session to the same host as the focused one.
    async newSession(){
      const s=this.sessions.get(this.active);
      if(!s){await this.openLocal('');return;}
      try{const id=await this.open({...s.info.target,label:s.info.title});this.activate(id);}catch(e){this.notify(e.message);}
    }
    // Ctrl+Tab / Ctrl+Shift+Tab: focus the next / previous session (brings a hidden one into view).
    cycle(dir){
      const ids=[...this.sessions.keys()];if(!ids.length)return;
      const i=ids.indexOf(this.active);this.activate(ids[((i<0?0:i)+dir+ids.length)%ids.length]);
    }
    // Ctrl+W: close the focused session and focus the one beside it, like closing a terminal tab.
    async closeActive(){
      const ids=[...this.sessions.keys()],i=ids.indexOf(this.active);if(i<0)return;
      const next=ids[i+1]||ids[i-1]||null;
      await this.close(ids[i],false);
      if(next&&this.sessions.has(next))this.activate(next);
    }
    async close(id,ask=true){
      const s=this.sessions.get(id);if(!s)return;
      if(ask&&!s.closed&&!await window.AODialog.confirm(isLocal(s)?`Close ${s.info.title}? Programs running in it will stop.`:`Disconnect ${s.info.title}? Running remote programs may stop.`))return;
      try{await this.api('ssh/sessions/'+id,'DELETE');}catch(e){this.notify(e.message);return;}
      if(this.broadcastEnabled&&this.broadcastTargets.has(id))this.stopBroadcast('A selected session was closed. Broadcast stopped.');
      this.broadcastTargets.delete(id);
      this.sessions.delete(id);this.rememberSpace(id,null);this.rememberReopen(id,null);clearTimeout(s.aiPoll);clearTimeout(s.retry);clearTimeout(s.resizeTimer);clearTimeout(s.compositionTimer);clearTimeout(s.inputTimer);clearTimeout(s.flashTimer);s.observer.disconnect();s.socket?.close();s.term.dispose();s.panel.remove();
      this.visible=this.visible.filter((x)=>x!==id);if(this.active===id)this.active=this.visible[0]||this.sessions.keys().next().value||null;this.arrange();
    }
    bindSplitter(handle,axis){
      handle.onpointerdown=(e)=>{handle.setPointerCapture(e.pointerId);handle.classList.add('dragging');e.preventDefault();};
      handle.onpointermove=(e)=>{if(!handle.hasPointerCapture(e.pointerId))return;const rect=$('sshPanels').getBoundingClientRect();const pct=axis==='x'?(e.clientX-rect.left)/rect.width*100:(e.clientY-rect.top)/rect.height*100;$('sshPanels').style.setProperty('--split-'+axis,Math.max(20,Math.min(80,pct))+'%');};
      handle.onpointerup=(e)=>{handle.releasePointerCapture(e.pointerId);handle.classList.remove('dragging');};
    }
    bindSidebar(){const handle=$('sshSidebarResizer');handle.onpointerdown=(e)=>{handle.setPointerCapture(e.pointerId);e.preventDefault();};handle.onpointermove=(e)=>{if(!handle.hasPointerCapture(e.pointerId))return;const rect=$('sshBody').getBoundingClientRect();const size=Math.max(240,Math.min(460,(e.clientX-rect.left)/zoom()));$('sshHosts').style.width=size+'px';handle.style.left=(size-3)+'px';};handle.onpointerup=(e)=>handle.releasePointerCapture(e.pointerId);}
  }
  window.SSHWorkspace=SSHWorkspace;window.SSHHighlight={rules:HIGHLIGHT_RULES,matches:highlightMatches,TerminalHighlighter,templates:COLOR_TEMPLATES,settings:colorSettings,save:saveColorSettings,
    template:colorTemplate,ruleColor,theme:terminalTheme,baseTheme:theme,on:highlightOn,setOn:setHighlightOn};
})();
