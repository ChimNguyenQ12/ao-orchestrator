/* Artifact viewer: fills a box with a readable view of one artifact file. Used by the Artifacts tab preview and by the
   floating pop-out windows. Reads many formats in the browser: images (incl. SVG), video, audio, PDF, Markdown, JSON, CSV/TSV,
   HTML (sandboxed, no scripts), source/text, and Word (.docx), Excel (.xlsx/.xlsm) and PowerPoint (.pptx) by unzipping them here.
   Shares the main page globals (esc). */
(() => {
  const ICON = { sheet: '▦', doc: '▤', pdf: '◧', slides: '◨', image: '🖼', video: '▶', audio: '♪', text: '≡', archive: '◫', other: '◻' };
  const fileUrl = (p, download) => `/api/artifacts/file?path=${encodeURIComponent(p)}${download ? '&download=1' : ''}`;
  const MAX_TEXT = 2_000_000, MAX_OFFICE = 30_000_000, MAX_PART = 40_000_000;
  const clip = (s) => s.length > 400_000 ? s.slice(0, 400_000) + '\n…' : s;
  const ext = (name) => (/\.([^.]+)$/.exec(name) || [, ''])[1].toLowerCase();

  /* ---- minimal ZIP reader (docx / xlsx / pptx are zip files) ---- */
  async function unzip(buf) {
    const v = new DataView(buf), u8 = new Uint8Array(buf);
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65_557); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Not a valid Office file');
    const count = v.getUint16(eocd + 10, true); let p = v.getUint32(eocd + 16, true);
    const dec = new TextDecoder(), entries = new Map();
    for (let n = 0; n < count && v.getUint32(p, true) === 0x02014b50; n++) {
      const flags = v.getUint16(p + 8, true), method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), usize = v.getUint32(p + 24, true);
      const nl = v.getUint16(p + 28, true), el = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
      const name = dec.decode(u8.subarray(p + 46, p + 46 + nl)); p += 46 + nl + el + cl;
      entries.set(name, { flags, method, csize, usize, off });
    }
    const read = async (name) => {
      const e = entries.get(name); if (!e) return null;
      if (e.usize > MAX_PART) throw new Error(`${name} is too large to show here`);
      const o = e.off, data = u8.subarray(o + 30 + v.getUint16(o + 26, true) + v.getUint16(o + 28, true), o + 30 + v.getUint16(o + 26, true) + v.getUint16(o + 28, true) + e.csize);
      if (e.method === 0) return dec.decode(data);
      if (e.method !== 8 || typeof DecompressionStream === 'undefined') throw new Error('This browser cannot unpack the file');
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return dec.decode(await new Response(stream).arrayBuffer());
    };
    return { names: [...entries.keys()], read };
  }
  const xml = (s) => new DOMParser().parseFromString(s, 'application/xml');
  const kids = (el, name) => [...el.children].filter((c) => c.localName === name);
  const first = (el, name) => kids(el, name)[0];
  const all = (el, name) => [...el.getElementsByTagNameNS('*', name)];

  /* ---- Word ---- */
  function docxPara(p, numbering) {
    const ppr = first(p, 'pPr'), style = ppr && first(ppr, 'pStyle')?.getAttribute('w:val') || ppr && first(ppr, 'pStyle')?.getAttributeNS('*', 'val') || '';
    let html = '';
    const walk = (node) => {
      for (const c of node.children) {
        if (c.localName === 'r') {
          const rpr = first(c, 'rPr'); let t = '';
          for (const x of c.children) t += x.localName === 't' ? esc(x.textContent) : x.localName === 'tab' ? '&emsp;' : x.localName === 'br' || x.localName === 'cr' ? '<br>' : '';
          if (!t) continue;
          const on = (n) => { const e = rpr && first(rpr, n); return e && !/^(0|false|none)$/i.test(e.getAttribute('w:val') || e.getAttributeNS('*', 'val') || ''); };
          if (on('b')) t = `<b>${t}</b>`; if (on('i')) t = `<i>${t}</i>`; if (on('u')) t = `<u>${t}</u>`; if (on('strike')) t = `<s>${t}</s>`;
          html += t;
        } else if (c.localName === 'hyperlink' || c.localName === 'smartTag' || c.localName === 'sdt' || c.localName === 'sdtContent' || c.localName === 'ins') walk(c);
      }
    };
    walk(p);
    const h = /^(Title|Heading\s?(\d))/i.exec(style), level = h ? (h[2] ? Math.min(+h[2] + 1, 6) : 1) : 0;
    const listed = ppr && first(ppr, 'numPr');
    if (!html.trim() && !level) return '';
    if (level) return `<h${level}>${html}</h${level}>`;
    return listed ? `<p class="dv-li">• ${html}</p>` : `<p>${html || '&nbsp;'}</p>`;
  }
  function docxBlocks(parent) {
    let out = '';
    for (const c of parent.children) {
      if (c.localName === 'p') out += docxPara(c);
      else if (c.localName === 'tbl') out += '<div class="art-table"><table>' + kids(c, 'tr').map((tr, i) => '<tr>' + kids(tr, 'tc').map((tc) => `<${i ? 'td' : 'th'} class="dv-wrap">${docxBlocks(tc)}</${i ? 'td' : 'th'}>`).join('') + '</tr>').join('') + '</table></div>';
      else if (c.localName === 'sdt') { const content = first(c, 'sdtContent'); if (content) out += docxBlocks(content); }
    }
    return out;
  }
  async function renderDocx(zip) {
    const main = await zip.read('word/document.xml'); if (!main) throw new Error('No document found in this file');
    const body = first(xml(main).documentElement, 'body'); if (!body) throw new Error('Empty document');
    return `<div class="dv-doc">${docxBlocks(body) || '<p class="dim">This document has no text.</p>'}</div>`;
  }

  /* ---- Excel ---- */
  const colIndex = (ref) => { let n = 0; for (const ch of /^[A-Z]+/i.exec(ref)?.[0] || '') n = n * 26 + ch.toUpperCase().charCodeAt(0) - 64; return n - 1; };
  const colName = (i) => { let s = ''; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s; return s; };
  async function renderXlsx(zip) {
    const shared = [], ss = await zip.read('xl/sharedStrings.xml');
    if (ss) for (const si of all(xml(ss).documentElement, 'si')) shared.push(all(si, 't').map((t) => t.textContent).join(''));
    const wb = await zip.read('xl/workbook.xml'); if (!wb) throw new Error('No workbook found in this file');
    const rels = xml(await zip.read('xl/_rels/workbook.xml.rels') || '<r/>'), target = new Map(all(rels.documentElement, 'Relationship').map((r) => [r.getAttribute('Id'), r.getAttribute('Target')]));
    const sheets = all(xml(wb).documentElement, 'sheet').map((s, i) => {
      const rid = s.getAttribute('r:id') || s.getAttributeNS('*', 'id'), t = target.get(rid) || `worksheets/sheet${i + 1}.xml`;
      return { name: s.getAttribute('name') || `Sheet ${i + 1}`, file: t.startsWith('/') ? t.slice(1) : 'xl/' + t };
    });
    const out = [];
    for (const sh of sheets.slice(0, 30)) {
      const raw = await zip.read(sh.file); if (raw == null) continue;
      const rows = []; let maxCol = 0, truncated = false;
      for (const row of all(xml(raw).documentElement, 'row')) {
        const r = (+row.getAttribute('r') || rows.length + 1) - 1;
        if (r >= 1000) { truncated = true; break; }
        const cells = [];
        for (const c of kids(row, 'c')) {
          const ci = colIndex(c.getAttribute('r') || ''), t = c.getAttribute('t'), vEl = first(c, 'v');
          let val = vEl ? vEl.textContent : '';
          if (t === 's') val = shared[+val] ?? ''; else if (t === 'inlineStr') val = all(c, 't').map((x) => x.textContent).join(''); else if (t === 'b') val = val === '1' ? 'TRUE' : 'FALSE';
          if (ci >= 0 && ci < 60) { cells[ci] = val; maxCol = Math.max(maxCol, ci + 1); }
        }
        rows[r] = cells;
      }
      const grid = [...rows.keys()].length ? Array.from({ length: rows.length }, (_, i) => rows[i] || []) : [];
      out.push({ name: sh.name, grid, maxCol, truncated });
    }
    if (!out.length) throw new Error('This workbook has no sheets');
    const table = (s) => `<div class="art-table"><table><tr><th class="dv-corner"></th>${Array.from({ length: s.maxCol }, (_, i) => `<th>${colName(i)}</th>`).join('')}</tr>${s.grid.map((r, i) => `<tr><th>${i + 1}</th>${Array.from({ length: s.maxCol }, (_, j) => `<td>${esc(r[j] ?? '')}</td>`).join('')}</tr>`).join('')}</table>${s.truncated ? '<p class="dim">First 1000 rows.</p>' : ''}</div>`;
    return `<div class="dv-tabs" role="tablist">${out.map((s, i) => `<button type="button" role="tab" data-dv-tab="${i}" class="${i ? '' : 'on'}">${esc(s.name)}</button>`).join('')}</div>` +
      out.map((s, i) => `<div class="dv-pane" data-dv-pane="${i}"${i ? ' hidden' : ''}>${table(s)}</div>`).join('');
  }

  /* ---- PowerPoint ---- */
  async function renderPptx(zip) {
    const slides = zip.names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/\d+/g).pop()) - parseInt(b.match(/\d+/g).pop()));
    if (!slides.length) throw new Error('No slides found in this file');
    let html = '';
    for (const [i, name] of slides.entries()) {
      const paras = all(xml(await zip.read(name)).documentElement, 'p').map((p) => all(p, 't').map((t) => t.textContent).join('')).filter((t) => t.trim());
      const note = zip.names.includes(`ppt/notesSlides/notesSlide${parseInt(name.match(/\d+/g).pop())}.xml`) ? all(xml(await zip.read(`ppt/notesSlides/notesSlide${parseInt(name.match(/\d+/g).pop())}.xml`)).documentElement, 'p').map((p) => all(p, 't').map((t) => t.textContent).join('')).filter((t) => t.trim() && !/^\d+$/.test(t.trim())) : [];
      html += `<section class="dv-slide"><div class="dv-slide-no">Slide ${i + 1}</div>${paras.length ? `<h3>${esc(paras[0])}</h3>${paras.slice(1).map((t) => `<p>${esc(t)}</p>`).join('')}` : '<p class="dim">No text on this slide.</p>'}${note.length ? `<div class="dv-notes"><b>Notes</b> ${esc(note.join(' '))}</div>` : ''}</section>`;
    }
    return `<div class="dv-slides">${html}</div>`;
  }

  /* ---- CSV ---- */
  function parseRows(s, sep) {
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) { if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
      else if (c === '"' && !cell) q = true;
      else if (c === sep) { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; if (rows.length > 501) break; }
      else cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  const office = (f, note) => `<div class="art-office"><span class="art-big art-${f.kind}">${ICON[f.kind] || ICON.other}</span><p>${note || 'This file type cannot be shown in the browser.'}</p>
    <div class="art-office-actions"><button type="button" class="primary" data-art-open="${esc(f.path)}">Open with default app</button><a class="button" href="${fileUrl(f.path, true)}" download="${esc(f.name)}">Download</a></div></div>`;
  const toggle = (label) => `<div class="art-md-tools"><button type="button" class="link" data-art-source aria-pressed="false">${label}</button></div>`;

  /** Fills `box` with the view of file f ({ path, name, kind, size, modified }). Safe to call again: the latest call wins. */
  async function fill(f, box) {
    const token = box._tok = (box._tok || 0) + 1, live = () => box._tok === token && box.isConnected;
    const set = (html) => { if (live()) box.innerHTML = html; };
    const src = fileUrl(f.path) + '&v=' + encodeURIComponent(f.modified || '');
    const e = ext(f.name);
    if (!box._wired) {
      box._wired = true;
      box.addEventListener('click', (ev) => {
        const tab = ev.target.closest('[data-dv-tab]');
        if (tab) { box.querySelectorAll('[data-dv-tab]').forEach((b) => b.classList.toggle('on', b === tab)); box.querySelectorAll('[data-dv-pane]').forEach((p) => { p.hidden = p.dataset.dvPane !== tab.dataset.dvTab; }); return; }
        const source = ev.target.closest('[data-art-source]');
        if (source) {
          const wrap = source.closest('.art-md-wrap'), view = wrap.querySelector('[data-dv-view]'), pre = wrap.querySelector('.art-pre'), showSource = pre.hidden;
          pre.hidden = !showSource; view.hidden = showSource;
          source.textContent = showSource ? 'Show formatted' : 'Show source'; source.setAttribute('aria-pressed', String(showSource));
        }
      });
    }
    if (f.kind === 'image') return set(`<div class="art-stage"><img src="${src}" alt="${esc(f.name)}"></div>`);
    if (f.kind === 'video') return set(`<div class="art-stage"><video src="${src}" controls preload="metadata"></video></div>`);
    if (f.kind === 'audio') return set(`<div class="art-stage"><audio src="${src}" controls preload="metadata"></audio></div>`);
    if (f.kind === 'pdf') return set(`<iframe class="art-pdf-frame" src="${src}" title="${esc(f.name)}"></iframe>`);
    if (['docx', 'xlsx', 'xlsm', 'pptx'].includes(e)) {
      if (f.size > MAX_OFFICE) return set(office(f, 'This file is too large to read here.'));
      set('<div class="art-text dim">Reading…</div>');
      try {
        const r = await fetch(src); if (!r.ok) throw new Error(r.statusText);
        const zip = await unzip(await r.arrayBuffer());
        const html = e === 'docx' ? await renderDocx(zip) : e === 'pptx' ? await renderPptx(zip) : await renderXlsx(zip);
        set(html + `<p class="dim dv-foot">Simplified view: text and tables only. Use “Open” for the full file.</p>`);
      } catch (err) { set(office(f, `Could not read this file here (${esc(err.message)}).`)); }
      return;
    }
    // Unknown types under 1 MB are read anyway and shown when they turn out to be text (configs without a known extension).
    const sniff = f.kind === 'other' && f.size <= 1_000_000;
    if (!((f.kind === 'text' || e === 'csv' || e === 'tsv') && f.size <= MAX_TEXT || sniff)) return set(office(f, ({ sheet: 'Spreadsheet', doc: 'Document', slides: 'Presentation', archive: 'Archive' }[f.kind] || 'This file type') + ' cannot be shown in the browser.'));
    set('<div class="art-text dim">Loading…</div>');
    try {
      const r = await fetch(src); if (!r.ok) throw new Error(r.statusText);
      const content = (await r.text()).replace(/^﻿/, ''); if (!live()) return;
      const head8k = content.slice(0, 8000), odd = (head8k.match(/[\u0000-\u0008\u000e-\u001f�]/g) || []).length;
      if (sniff && (head8k.includes('\u0000') || odd > head8k.length / 50)) return set(office(f));
      if (/^(md|markdown)$/.test(e) && window.AOWorkspace?.markdown)
        return set(`<div class="art-md-wrap">${toggle('Show source')}<div class="answer art-md" data-dv-view>${AOWorkspace.markdown(clip(content))}</div><pre class="art-pre" hidden>${esc(clip(content))}</pre></div>`);
      if (/^(html|htm)$/.test(e))
        // No scripts and no access to this app: the sandbox is empty.
        return set(`<div class="art-md-wrap dv-html">${toggle('Show source')}<iframe class="dv-html-frame" data-dv-view sandbox="" referrerpolicy="no-referrer" title="${esc(f.name)}" srcdoc="${esc(clip(content))}"></iframe><pre class="art-pre" hidden>${esc(clip(content))}</pre></div>`);
      if (e === 'json') { let pretty = content; try { pretty = JSON.stringify(JSON.parse(content), null, 2); } catch {} return set(`<pre class="art-pre">${esc(clip(pretty))}</pre>`); }
      if (/^(jsonl|ndjson)$/.test(e)) return set(`<pre class="art-pre">${esc(clip(content.split('\n').map((l) => { try { return l.trim() ? JSON.stringify(JSON.parse(l)) : l; } catch { return l; } }).join('\n')))}</pre>`);
      if (e === 'csv' || e === 'tsv') {
        const sep = e === 'tsv' ? '\t' : [',', ';', '\t'].sort((a, b) => content.split('\n')[0].split(b).length - content.split('\n')[0].split(a).length)[0];
        const rows = parseRows(content, sep).slice(0, 501);
        return set(`<div class="art-table"><table>${rows.map((r, i) => `<tr>${r.map((c) => i ? `<td>${esc(c)}</td>` : `<th>${esc(c)}</th>`).join('')}</tr>`).join('')}</table>${rows.length > 500 ? '<p class="dim">First 500 rows.</p>' : ''}</div>`);
      }
      set(`<pre class="art-pre">${esc(clip(content))}</pre>`);
    } catch (err) { if (live()) box.textContent = 'Could not load: ' + err.message; }
  }

  window.AOArtifactView = { fill, fileUrl, ICON };
})();
