// Inventory import/export as CSV: one host per row, a header row names the columns.
// CSV opens in Excel / Google Sheets, can be pasted straight from a spreadsheet (tab separated)
// and moves an inventory to another computer. Secrets never go in the file: the credential
// column names a saved login (Credentials) by its label.
export const INVENTORY_COLUMNS = ['name', 'host', 'port', 'user', 'group', 'credential', 'ssh_alias'];
const HEADER_NAMES = {
  name: ['name', 'label', 'display name', 'display_name', 'title'],
  host: ['host', 'hostname', 'ip', 'address', 'server'],
  port: ['port'],
  user: ['user', 'username', 'user name', 'login user'],
  group: ['group', 'groups', 'folder', 'path'],
  credential: ['credential', 'login', 'saved login', 'credentials'],
  ssh_alias: ['ssh_alias', 'alias', 'ssh alias', 'ssh config'],
};
export const MAX_IMPORT_ROWS = 5000;
const MAX_IMPORT_BYTES = 2_000_000;

// Delimiter of the header line: tab (pasted from a spreadsheet), semicolon (Excel in some locales) or comma.
function delimiterOf(line) {
  let best = ',', most = 0;
  for (const d of ['\t', ';', ',']) {
    let n = 0, quoted = false;
    for (const ch of line) { if (ch === '"') quoted = !quoted; else if (ch === d && !quoted) n++; }
    if (n > most) { most = n; best = d; }
  }
  return best;
}

// RFC 4180 style: quoted cells may hold the delimiter, quotes ("") and line breaks.
export function parseCsv(text) {
  const src = String(text ?? '').replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#')) || '';
  const d = delimiterOf(firstLine), rows = [];
  let row = [], cell = '', quoted = false, line = 1, rowLine = 1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else { if (ch === '\n') line++; cell += ch; }
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === d) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); rows.push({ line: rowLine, cells: row }); row = []; cell = ''; line++; rowLine = line;
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push({ line: rowLine, cells: row }); }
  return rows;
}

// A spreadsheet would run a cell that starts with = + - @ as a formula; export prefixes those with '.
const unformula = (v) => /^'[=+\-@]/.test(v) ? v.slice(1) : v;

/** Parse an inventory file. Returns { columns, rows: [{ line, name, host, ... }], errors: [{ line, error }] }. */
export function parseInventory(text) {
  if (String(text ?? '').length > MAX_IMPORT_BYTES) throw new Error('The file is larger than 2 MB. Split it and import the parts.');
  const all = parseCsv(text).filter((r) => r.cells.some((c) => c.trim()) && !r.cells[0].trim().startsWith('#'));
  if (!all.length) throw new Error('The file is empty. The first row must be the header: ' + INVENTORY_COLUMNS.join(','));
  const header = all[0].cells.map((c) => c.trim().toLowerCase());
  const index = {};
  for (const [key, names] of Object.entries(HEADER_NAMES)) { const at = header.findIndex((h) => names.includes(h)); if (at >= 0) index[key] = at; }
  if (index.host === undefined && index.ssh_alias === undefined) {
    throw new Error('The first row must be the header, with at least a host column: ' + INVENTORY_COLUMNS.join(','));
  }
  const body = all.slice(1);
  if (body.length > MAX_IMPORT_ROWS) throw new Error(`Import at most ${MAX_IMPORT_ROWS} hosts at a time`);
  const rows = [], errors = [];
  for (const r of body) {
    const get = (key) => index[key] === undefined ? undefined : unformula(String(r.cells[index[key]] ?? '').trim());
    const row = { line: r.line, name: get('name') || '', host: get('host') || '', port: get('port') || '', user: get('user') || '',
      group: get('group'), credential: get('credential') || '', alias: get('ssh_alias') || '' };
    if (!row.host && !row.alias) { errors.push({ line: r.line, error: 'No host' }); continue; }
    if (row.port && !/^\d{1,5}$/.test(row.port)) { errors.push({ line: r.line, error: `Invalid port: ${row.port}` }); continue; }
    rows.push(row);
  }
  return { columns: Object.keys(index), rows, errors };
}

function cell(value) {
  let v = String(value ?? '');
  if (/^[=+\-@]/.test(v)) v = "'" + v;
  return /[",;\t\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}
/** Hosts as CSV text (header + one row per host), ready for Excel or another computer. */
export function inventoryCsv(hosts) {
  const lines = [INVENTORY_COLUMNS.join(',')];
  for (const h of hosts) {
    lines.push([h.label || h.saved?.label || '', h.host, h.port || '', h.user || '', h.group || '',
      h.saved?.credential?.label || '', h.name || ''].map(cell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
