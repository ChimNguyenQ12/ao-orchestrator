import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { test } from 'node:test';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const browser = [process.env.AO_TEST_BROWSER, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));

test('Artifacts pop-out and viewer scripts are served and loaded by the page', () => {
  const index = read('../ui/index.html'), server = read('../src/server.js');
  for (const name of ['artifact-view', 'artifact-float']) {
    assert.match(server, new RegExp(`'/assets/${name}\\.js': \\['ui/${name}\\.js'`));
    assert.ok(index.includes(`<script src="/assets/${name}.js"></script>`));
  }
  assert.ok(index.indexOf('artifact-view.js') < index.indexOf('/assets/artifacts.js'));
  assert.ok(index.includes('id="artPopSel"'));
});

// A tiny zip writer: enough to build docx/xlsx/pptx fixtures without a dependency.
function zip(files) {
  const parts = [], central = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name), raw = Buffer.from(text), data = zlib.deflateRawSync(raw);
    const crc = zlib.crc32 ? zlib.crc32(raw) : 0;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(offset, 42);
    parts.push(local, nameBuf, data); central.push(cd, nameBuf); offset += 30 + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

test('Viewer reads Word, Excel and PowerPoint files in the browser', { skip: !browser && 'no Chromium-based browser found' }, async () => {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"', A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
  const files = {
    'a.docx': zip({ 'word/document.xml': `<w:document ${W}><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Báo cáo</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cột</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>` }),
    'a.xlsx': zip({ 'xl/workbook.xml': `<workbook ${S}><sheets><sheet name="Doanh thu" r:id="rId1"/></sheets></workbook>`, 'xl/_rels/workbook.xml.rels': '<Relationships xmlns="x"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': `<sst ${S}><si><t>Tổng</t></si></sst>`, 'xl/worksheets/sheet1.xml': `<worksheet ${S}><sheetData><row r="1"><c r="B1" t="s"><v>0</v></c></row><row r="2"><c r="B2"><v>42</v></c></row></sheetData></worksheet>` }),
    'a.pptx': zip({ 'ppt/slides/slide1.xml': `<p:sld xmlns:p="p" ${A}><a:p><a:r><a:t>Tiêu đề</a:t></a:r></a:p><a:p><a:r><a:t>Ý chính</a:t></a:r></a:p></p:sld>` }),
  };
  const page = `<!doctype html><meta charset=utf-8><body><pre id=o></pre><script>const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));</script><script src="/view.js"></script><script>
    (async()=>{const out=[];for(const [n,kind] of [['a.docx','doc'],['a.xlsx','sheet'],['a.pptx','slides']]){const b=document.createElement('div');document.body.append(b);
      await AOArtifactView.fill({path:n,name:n,kind,size:900,modified:''},b);await new Promise(r=>setTimeout(r,300));out.push(n+':'+b.innerText.replace(/\\s+/g,' '));}
      document.getElementById('o').textContent=out.join('|');})();</script>`;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/view.js') { res.setHeader('content-type', 'text/javascript'); return res.end(read('../ui/artifact-view.js')); }
    if (u.pathname === '/api/artifacts/file') return res.end(files[u.searchParams.get('path')]);
    res.setHeader('content-type', 'text/html'); res.end(page);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tmp = fileURLToPath(new URL('../.ao/tmp/', import.meta.url)); fs.mkdirSync(tmp, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tmp, 'view-'));
  try {
    const r = await new Promise((resolve) => execFile(browser, ['--headless=new', '--disable-gpu', `--user-data-dir=${profile}`, '--virtual-time-budget=6000', '--dump-dom', `http://127.0.0.1:${server.address().port}/`], { timeout: 60_000, maxBuffer: 1 << 24 }, (error, stdout) => resolve({ error, stdout })));
    const text = (r.stdout.match(/<pre id="o">([\s\S]*?)<\/pre>/) || [])[1] || '';
    assert.match(text, /a\.docx:[^|]*Báo cáo[^|]*Cột/);
    assert.match(text, /a\.xlsx:[^|]*Doanh thu[^|]*Tổng[^|]*42/);
    assert.match(text, /a\.pptx:[^|]*Slide 1[^|]*Tiêu đề[^|]*Ý chính/);
  } finally { server.close(); fs.rmSync(profile, { recursive: true, force: true }); }
});
