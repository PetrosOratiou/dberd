import { Diagram, SCHEMA_COLORS, shortType } from './diagram.js';
import { analyze, summarize, formatBytes, formatCount } from './analysis.js';
import { toMermaid, toDbml, toMarkdown, toJson } from './exporters.js';
import { DataTable } from './datatable.js';

const api = window.api;
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const DEFAULT_PORTS = { postgres: '5432', mysql: '3306' };
const DIALECT_NAMES = { postgres: 'PostgreSQL', mysql: 'MySQL', sqlite: 'SQLite' };

const state = {
  conn: null, // connection in use (may include a typed password, kept in memory only)
  schemas: [],
  model: null,
  findings: [],
  prefs: { theme: 'system', displayMode: 'all', showTypes: true, layout: 'layered-right', legend: true },
  saved: [],
  editing: null, // id of the saved connection shown in the form
  dialect: 'postgres',
  search: '',
};

// ---------- diagram ----------
const diagram = new Diagram($('#diagram'), {
  onSelect: (sel) => { renderDetails(sel); highlightListSelection(); },
  onChange: () => scheduleSaveLayout(),
  onView: (v) => { $('#btn-zoom-label').textContent = `${Math.round(v.k * 100)}%`; },
  onOpen: (id) => focusRelated(id),
});

// ---------- prefs & theme ----------
const media = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = state.prefs.theme === 'dark' || (state.prefs.theme === 'system' && media.matches);
  document.documentElement.classList.toggle('dark', dark);
  diagram.setOptions({ dark });
  $('#btn-theme').title = `Theme: ${state.prefs.theme} (click to change)`;
  api.setTheme(state.prefs.theme).catch(() => {});
}
media.addEventListener('change', applyTheme);
function savePrefs() { api.savePrefs(state.prefs).catch(() => {}); }

// ---------- helpers ----------
let toastTimer;
function toast(html, ms = 3500) {
  const t = $('#toast');
  t.innerHTML = html;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function setLoading(text) {
  $('#loading').hidden = !text;
  if (text) $('#loading-text').textContent = text;
}
function tableLabel(id) {
  const t = diagram.tableById && diagram.tableById.get(id);
  if (!t) return id;
  return diagram.multiSchema ? `${t.schema}.${t.name}` : t.name;
}
function connLabel(c) {
  if (!c) return '';
  if (c.name) return c.name;
  if (c.dialect === 'sqlite') return (c.file || '').split(/[\\/]/).pop();
  if (c.useUrl) return 'Connection URL';
  return `${c.database || '(default)'} @ ${c.host || 'localhost'}${c.port ? ':' + c.port : ''}`;
}

// ---------- layout persistence ----------
let saveTimer;
function scheduleSaveLayout() {
  if (!state.conn || !state.model) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    api.saveLayout(layoutKeyConn(), { positions: diagram.getPositions(), hidden: [...diagram.hidden], schemas: state.schemas }).catch(() => {});
  }, 400);
}
function layoutKeyConn() {
  const { password, connectionString, ...rest } = state.conn;
  return rest;
}

// ---------- loading a model ----------
async function loadModel(model, { keepPositions = false } = {}) {
  state.model = model;
  state.findings = analyze(model);
  const prevPositions = keepPositions ? diagram.getPositions() : null;
  const prevHidden = keepPositions ? [...diagram.hidden] : null;
  diagram.setModel(model);

  let needsLayout = false;
  if (keepPositions) {
    diagram.setPositions(prevPositions);
    diagram.hidden = new Set(prevHidden.filter((id) => diagram.tableById.has(id)));
  } else {
    const saved = await api.loadLayout(layoutKeyConn()).catch(() => null);
    diagram.setPositions(saved && saved.positions);
    diagram.hidden = new Set(((saved && saved.hidden) || []).filter((id) => diagram.tableById.has(id)));
    const visibleIds = diagram.visibleTables().map((t) => t.id);
    needsLayout = !visibleIds.some((id) => diagram.positions.has(id));
  }
  $('#empty').hidden = true;
  $('#legend').hidden = !state.prefs.legend;
  $('#btn-legend').hidden = state.prefs.legend;
  if (needsLayout) {
    await diagram.autoLayout(state.prefs.layout);
    scheduleSaveLayout();
  } else {
    diagram.placeMissing();
    diagram.render();
    if (!keepPositions) diagram.fit();
  }
  $('#conn-pill').hidden = false;
  $('#conn-label').textContent = `${model.database} · ${DIALECT_NAMES[model.dialect]}`;
  $('#conn-pill').title = connLabel(state.conn);
  for (const b of ['#btn-refresh', '#btn-layout', '#btn-export']) $(b).disabled = false;
  renderSidebar();
  renderAnalysis();
  renderStatus();
  renderDetails(null);
}

function renderStatus() {
  const m = state.model;
  if (!m) return;
  const s = summarize(m);
  $('#status-left').textContent =
    `${s.tables} tables${s.views ? ` · ${s.views} views` : ''} · ${s.columns} columns · ${s.relations} relationships · ${s.indexes} indexes`;
  const version = (m.version || '').split(/ on | \(|,/)[0];
  $('#status-right').textContent = `${version} · loaded ${new Date(m.loadedAt).toLocaleTimeString()}`;
}

// ---------- sidebar: tables ----------
function renderSidebar() {
  const m = state.model;
  const list = $('#table-list');
  if (!m) { list.innerHTML = ''; return; }
  const q = state.search.trim().toLowerCase();
  const relCount = new Map();
  for (const r of m.relations) {
    relCount.set(r.from, (relCount.get(r.from) || 0) + 1);
    relCount.set(r.to, (relCount.get(r.to) || 0) + 1);
  }
  const groups = new Map();
  for (const t of m.tables) {
    let match = '';
    if (q) {
      if (!t.name.toLowerCase().includes(q)) {
        const cols = t.columns.filter((c) => c.name.toLowerCase().includes(q)).map((c) => c.name);
        if (!cols.length) continue;
        match = cols.slice(0, 3).join(', ') + (cols.length > 3 ? '…' : '');
      }
    }
    if (!groups.has(t.schema)) groups.set(t.schema, []);
    groups.get(t.schema).push({ t, match });
  }
  const colorOf = (s) => SCHEMA_COLORS[Math.max(0, m.schemas.indexOf(s)) % SCHEMA_COLORS.length];
  let html = '';
  for (const [schema, items] of groups) {
    html += `<div class="schema-group"><div class="schema-name"><span class="swatch" style="background:${colorOf(schema)}"></span>${esc(schema)} <span>${items.length}</span></div>`;
    for (const { t, match } of items) {
      const hidden = diagram.hidden.has(t.id);
      html += `<div class="trow${hidden ? ' hidden-table' : ''}" data-id="${esc(t.id)}" title="${esc(t.id)}">
        <input type="checkbox" ${hidden ? '' : 'checked'} title="Show in diagram">
        <span class="tname${t.kind !== 'table' ? ' view' : ''}">${esc(t.name)}${match ? `<span class="match">${esc(match)}</span>` : ''}</span>
        <span class="tmeta">${t.columns.length}c${relCount.get(t.id) ? ` · ${relCount.get(t.id)}r` : ''}</span>
      </div>`;
    }
    html += '</div>';
  }
  list.innerHTML = html || '<div class="no-findings">No tables match.</div>';
  $('#count-tables').textContent = m.tables.length;
  $('#visible-count').textContent = `${m.tables.length - diagram.hidden.size} of ${m.tables.length} shown`;
  highlightListSelection();
}
function highlightListSelection() {
  const sel = diagram.selection;
  for (const row of $$('.trow')) row.classList.toggle('selected', !!sel && sel.type === 'table' && sel.id === row.dataset.id);
}

$('#table-list').addEventListener('click', (e) => {
  const row = e.target.closest('.trow');
  if (!row) return;
  const id = row.dataset.id;
  if (e.target.matches('input[type=checkbox]')) {
    setHidden(id, !e.target.checked);
    return;
  }
  revealTable(id);
});
function setHidden(id, hide) {
  if (hide) diagram.hidden.add(id); else diagram.hidden.delete(id);
  diagram.placeMissing();
  diagram.render();
  renderSidebar();
  scheduleSaveLayout();
}
function revealTable(id) {
  if (diagram.hidden.has(id)) setHidden(id, false);
  diagram.select({ type: 'table', id });
  diagram.centerOn(id);
}
$('#search').addEventListener('input', (e) => { state.search = e.target.value; renderSidebar(); });
$('#btn-show-all').addEventListener('click', () => {
  diagram.hidden.clear();
  diagram.placeMissing();
  diagram.render();
  renderSidebar();
  scheduleSaveLayout();
});
$('#btn-hide-all').addEventListener('click', () => {
  if (!state.model) return;
  // With a filter active, hide only the matching tables
  const ids = state.search ? $$('.trow').map((r) => r.dataset.id) : state.model.tables.map((t) => t.id);
  ids.forEach((id) => diagram.hidden.add(id));
  diagram.select(null);
  diagram.render();
  renderSidebar();
  scheduleSaveLayout();
});

function focusRelated(id) {
  const keep = new Set([id]);
  for (const r of state.model.relations) {
    if (r.from === id) keep.add(r.to);
    if (r.to === id) keep.add(r.from);
  }
  diagram.hidden = new Set(state.model.tables.map((t) => t.id).filter((x) => !keep.has(x)));
  diagram.placeMissing();
  diagram.render();
  diagram.select({ type: 'table', id }, { silent: true });
  diagram.fit();
  renderSidebar();
  scheduleSaveLayout();
}

// ---------- sidebar: analysis ----------
function renderAnalysis() {
  const m = state.model;
  if (!m) return;
  const s = summarize(m);
  const hasSize = m.tables.some((t) => t.sizeBytes != null);
  $('#summary').innerHTML = [
    [s.tables, 'tables'], [s.relations, 'relationships'], [s.columns, 'columns'], [s.indexes, 'indexes'],
    [formatCount(s.rows), 'rows (estimated)'], hasSize ? [formatBytes(s.size), 'on disk'] : [s.views, 'views'],
  ].map(([v, l]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
  const warn = state.findings.filter((f) => f.severity !== 'info').length;
  const c = $('#count-findings');
  c.textContent = state.findings.length;
  c.classList.toggle('warn', warn > 0);
  if (!state.findings.length) {
    $('#findings').innerHTML = '<div class="no-findings">No problems found. Nice schema.</div>';
    return;
  }
  const titles = { error: 'Errors', warn: 'Warnings', info: 'Suggestions' };
  let html = '';
  for (const sev of ['error', 'warn', 'info']) {
    const items = state.findings.map((f, i) => ({ f, i })).filter(({ f }) => f.severity === sev);
    if (!items.length) continue;
    html += `<div class="finding-group"><h3>${titles[sev]} (${items.length})</h3>`;
    for (const { f, i } of items) {
      html += `<div class="finding" data-i="${i}"><span class="sev ${sev}"></span><div><div class="ftitle">${esc(f.title)}</div><div class="fdetail">${esc(f.detail)}</div></div></div>`;
    }
    html += '</div>';
  }
  $('#findings').innerHTML = html;
}
$('#findings').addEventListener('click', (e) => {
  const el = e.target.closest('.finding');
  if (!el) return;
  const f = state.findings[Number(el.dataset.i)];
  if (f && f.tableId) revealTable(f.tableId);
});

for (const tab of $$('.tab')) {
  tab.addEventListener('click', () => {
    $$('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    $('#tab-tables').hidden = tab.dataset.tab !== 'tables';
    $('#tab-analysis').hidden = tab.dataset.tab !== 'analysis';
  });
}

// ---------- details panel ----------
function relSentence(r) {
  const child = `<b>${esc(tableLabel(r.from))}</b>`;
  const parent = `<b>${esc(tableLabel(r.to))}</b>`;
  const belongs = r.parentOptional ? 'belongs to zero or one' : 'belongs to exactly one';
  const has = r.childCardinality === 'one' ? 'zero or one' : 'zero or many';
  return `Each ${child} row ${belongs} ${parent} row. Each ${parent} row has ${has} ${child} rows.`;
}

function renderDetails(sel) {
  const panel = $('#details');
  const body = $('#details-body');
  const m = state.model;
  if (!sel || !m) { panel.hidden = true; return; }
  panel.hidden = false;
  if (sel.type === 'relation') {
    const r = m.relations[sel.index];
    body.innerHTML = `
      <h2>${esc(r.name)}</h2>
      <div class="sub">Foreign key relationship</div>
      <p class="sentence">${relSentence(r)}</p>
      <dl class="kv">
        <dt>Child</dt><dd>${esc(tableLabel(r.from))} (${esc(r.fromColumns.join(', '))})</dd>
        <dt>Parent</dt><dd>${esc(tableLabel(r.to))} (${esc(r.toColumns.join(', '))})</dd>
        <dt>Cardinality</dt><dd>${r.childCardinality === 'one' ? 'one-to-one' : 'one-to-many'}</dd>
        <dt>Required</dt><dd>${r.parentOptional ? 'no (nullable)' : 'yes (not null)'}</dd>
        <dt>On delete</dt><dd>${esc(r.onDelete)}</dd>
        <dt>On update</dt><dd>${esc(r.onUpdate)}</dd>
      </dl>
      <div class="details-actions">
        <button class="btn small" data-goto="${esc(r.from)}">Go to ${esc(tableLabel(r.from))}</button>
        <button class="btn small" data-goto="${esc(r.to)}">Go to ${esc(tableLabel(r.to))}</button>
      </div>`;
    return;
  }
  const t = diagram.tableById.get(sel.id);
  if (!t) { panel.hidden = true; return; }
  const outs = m.relations.map((r, i) => ({ r, i })).filter(({ r }) => r.from === t.id);
  const ins = m.relations.map((r, i) => ({ r, i })).filter(({ r }) => r.to === t.id);
  const tf = state.findings.filter((f) => f.tableId === t.id);
  let html = `
    <h2>${esc(t.name)}</h2>
    <div class="sub">${esc(t.schema)} · ${esc(t.kind)}</div>
    ${t.comment ? `<div class="comment">${esc(t.comment)}</div>` : ''}
    <dl class="kv">
      <dt>Rows</dt><dd>${t.rowEstimate == null ? 'unknown' : `≈ ${t.rowEstimate.toLocaleString()}`}</dd>
      ${t.sizeBytes != null ? `<dt>Size</dt><dd>${formatBytes(t.sizeBytes)}</dd>` : ''}
      <dt>Primary key</dt><dd>${t.primaryKey.length ? esc(t.primaryKey.join(', ')) : '<span class="muted">none</span>'}</dd>
    </dl>
    <div class="details-actions">
      <button class="btn small primary" data-act="data" title="Browse and search this ${t.kind === 'table' ? 'table' : 'view'}'s rows">View data</button>
      <button class="btn small" data-act="focus">Show only related</button>
      <button class="btn small" data-act="center">Center</button>
      <button class="btn small" data-act="hide">Hide</button>
    </div>
    <h3>Columns (${t.columns.length})</h3>
    <table class="cols">`;
  for (const c of t.columns) {
    const tags = `${c.pk ? '<span class="tag pk">PK</span>' : ''}${c.fk ? '<span class="tag fk">FK</span>' : ''}${c.unique && !c.pk ? '<span class="tag uq">UQ</span>' : ''}${!c.nullable ? '<span class="tag nn">NOT NULL</span>' : ''}`;
    html += `<tr><td class="cname">${esc(c.name)}<div>${tags}</div>${c.comment ? `<div class="muted small">${esc(c.comment)}</div>` : ''}</td>
      <td class="ctype" title="${esc(c.type)}">${esc(shortType(c.type))}${c.default != null ? `<div class="cdefault">= ${esc(c.default)}</div>` : ''}</td></tr>`;
  }
  html += '</table>';
  if (outs.length) {
    html += `<h3>References (${outs.length})</h3>`;
    for (const { r, i } of outs) html += `<div class="rel" data-rel="${i}"><div>→ ${esc(tableLabel(r.to))}${r.external ? ' <span class="tag view">not loaded</span>' : ''}</div><div class="rel-cols">(${esc(r.fromColumns.join(', '))}) → (${esc(r.toColumns.join(', '))}) · on delete ${esc(r.onDelete.toLowerCase())}</div></div>`;
  }
  if (ins.length) {
    html += `<h3>Referenced by (${ins.length})</h3>`;
    for (const { r, i } of ins) html += `<div class="rel" data-rel="${i}"><div>← ${esc(tableLabel(r.from))}</div><div class="rel-cols">${esc(r.fromColumns.join(', '))}</div></div>`;
  }
  if (t.indexes.length) {
    html += `<h3>Indexes (${t.indexes.length})</h3>`;
    for (const ix of t.indexes) html += `<div class="code">${esc(ix.definition || `${ix.name} (${ix.columns.join(', ')})`)}</div>`;
  }
  if (t.checks.length) {
    html += `<h3>Checks (${t.checks.length})</h3>`;
    for (const ch of t.checks) html += `<div class="code">${ch.name ? esc(ch.name) + ': ' : ''}${esc(ch.definition)}</div>`;
  }
  if (tf.length) {
    html += `<h3>Review (${tf.length})</h3>`;
    for (const f of tf) html += `<div class="finding" style="cursor:default"><span class="sev ${f.severity}"></span><div><div class="ftitle">${esc(f.title)}</div><div class="fdetail">${esc(f.detail)}</div></div></div>`;
  }
  body.innerHTML = html;
  body.dataset.table = t.id;
}
$('#details-body').addEventListener('click', (e) => {
  const goto = e.target.closest('[data-goto]');
  if (goto) { if (diagram.tableById.has(goto.dataset.goto)) revealTable(goto.dataset.goto); return; }
  const rel = e.target.closest('[data-rel]');
  if (rel) {
    const r = state.model.relations[Number(rel.dataset.rel)];
    if (diagram.isVisible(r.from) && diagram.isVisible(r.to)) diagram.select({ type: 'relation', index: Number(rel.dataset.rel) });
    else if (!r.external) { setHidden(r.from, false); setHidden(r.to, false); diagram.select({ type: 'relation', index: Number(rel.dataset.rel) }); }
    return;
  }
  const act = e.target.closest('[data-act]');
  if (!act) return;
  const id = $('#details-body').dataset.table;
  if (act.dataset.act === 'data') openData(id);
  if (act.dataset.act === 'focus') focusRelated(id);
  if (act.dataset.act === 'center') diagram.centerOn(id);
  if (act.dataset.act === 'hide') { diagram.select(null); setHidden(id, true); }
});
$('#btn-details-close').addEventListener('click', () => diagram.select(null));

// ---------- data viewer ----------
const dataDlg = $('#data-dialog');
const dataTable = new DataTable($('#data-table'), { pageSize: 50 });
function openData(id) {
  const t = state.model && state.model.tables.find((x) => x.id === id);
  if (!t || !state.conn) return null;
  const multiSchema = state.model.schemas.length > 1 || state.model.dialect === 'postgres';
  $('#data-title').textContent = multiSchema ? `${t.schema}.${t.name}` : t.name;
  $('#data-sub').textContent = `${t.kind} · ${t.columns.length} columns${t.primaryKey.length ? ` · ordered by ${t.primaryKey.join(', ')}` : ''} · read-only`;
  const conn = state.conn;
  const done = dataTable.open({
    columns: t.columns,
    load: (q) => api.rows(conn, { schema: t.schema, table: t.name, orderBy: t.primaryKey, ...q }),
  });
  if (!dataDlg.open) dataDlg.showModal();
  dataTable.focus();
  return done;
}
$('#btn-data-close').addEventListener('click', () => dataDlg.close());
// A click on the dimmed backdrop (the dialog box itself, outside its content) closes it
dataDlg.addEventListener('click', (e) => { if (e.target === dataDlg) dataDlg.close(); });
// 'close' fires later, as a task: skip if the viewer was opened again meanwhile
dataDlg.addEventListener('close', () => { if (!dataDlg.open) dataTable.clear(); });
const modalOpen = () => dlg.open || dataDlg.open;

// ---------- toolbar ----------
$('#sel-display').addEventListener('change', (e) => {
  state.prefs.displayMode = e.target.value;
  diagram.setOptions({ displayMode: e.target.value });
  savePrefs();
});
$('#chk-types').addEventListener('change', (e) => {
  state.prefs.showTypes = e.target.checked;
  diagram.setOptions({ showTypes: e.target.checked });
  savePrefs();
});
$('#sel-layout').addEventListener('change', (e) => { state.prefs.layout = e.target.value; savePrefs(); runLayout(); });
$('#btn-layout').addEventListener('click', runLayout);
async function runLayout() {
  if (!state.model) return;
  setLoading('Arranging tables…');
  try {
    await diagram.autoLayout(state.prefs.layout);
    scheduleSaveLayout();
  } catch (err) {
    toast(esc(err.message));
  } finally {
    setLoading(null);
  }
}
$('#btn-zoom-in').addEventListener('click', () => diagram.zoomBy(1.2));
$('#btn-zoom-out').addEventListener('click', () => diagram.zoomBy(1 / 1.2));
$('#btn-zoom-label').addEventListener('click', () => diagram.fit());
$('#btn-theme').addEventListener('click', () => {
  const order = ['system', 'light', 'dark'];
  state.prefs.theme = order[(order.indexOf(state.prefs.theme) + 1) % order.length];
  applyTheme();
  savePrefs();
  toast(`Theme: ${state.prefs.theme}`, 1500);
});
$('#btn-legend-close').addEventListener('click', () => { state.prefs.legend = false; $('#legend').hidden = true; $('#btn-legend').hidden = false; savePrefs(); });
$('#btn-legend').addEventListener('click', () => { state.prefs.legend = true; $('#legend').hidden = false; $('#btn-legend').hidden = true; savePrefs(); });
$('#btn-refresh').addEventListener('click', refresh);

async function refresh() {
  if (!state.conn) return;
  setLoading('Reading schema…');
  try {
    const model = await api.introspect(state.conn, state.schemas);
    const sel = diagram.selection;
    await loadModel(model, { keepPositions: true });
    if (sel && sel.type === 'table' && diagram.tableById.has(sel.id)) diagram.select(sel);
    toast('Schema reloaded', 1500);
  } catch (err) {
    toast(`Refresh failed: ${esc(err.message)}`, 6000);
  } finally {
    setLoading(null);
  }
}

// ---------- export ----------
$('#btn-export').addEventListener('click', (e) => { e.stopPropagation(); $('#export-menu').hidden = !$('#export-menu').hidden; });
document.addEventListener('click', () => { $('#export-menu').hidden = true; });
$('#export-menu').addEventListener('click', (e) => {
  const b = e.target.closest('[data-export]');
  if (b) doExport(b.dataset.export);
});

async function doExport(kind) {
  $('#export-menu').hidden = true;
  const m = state.model;
  if (!m) return;
  const visible = diagram.visibleTables().map((t) => t.id);
  const base = String(m.database || 'schema').replace(/[^\w.-]+/g, '_');
  try {
    let opts;
    if (kind === 'png') {
      setLoading('Rendering image…');
      const base64 = await diagram.exportPng(2);
      opts = { defaultName: `${base}-erd.png`, filters: [{ name: 'PNG image', extensions: ['png'] }], base64 };
    } else if (kind === 'svg') {
      opts = { defaultName: `${base}-erd.svg`, filters: [{ name: 'SVG image', extensions: ['svg'] }], text: diagram.exportSvg().svg };
    } else if (kind === 'mermaid') {
      opts = { defaultName: `${base}.mmd`, filters: [{ name: 'Mermaid', extensions: ['mmd', 'md'] }], text: toMermaid(m, visible) };
    } else if (kind === 'dbml') {
      opts = { defaultName: `${base}.dbml`, filters: [{ name: 'DBML', extensions: ['dbml'] }], text: toDbml(m, visible) };
    } else if (kind === 'markdown') {
      opts = { defaultName: `${base}-data-dictionary.md`, filters: [{ name: 'Markdown', extensions: ['md'] }], text: toMarkdown(m, visible, state.findings) };
    } else if (kind === 'json') {
      opts = { defaultName: `${base}-schema.json`, filters: [{ name: 'JSON', extensions: ['json'] }], text: toJson(m, visible) };
    }
    setLoading(null);
    const file = await api.saveFile(opts);
    if (file) {
      toast(`Saved ${esc(file.split(/[\\/]/).pop())} <a id="toast-reveal">Show in folder</a>`, 5000);
      const a = $('#toast-reveal');
      if (a) a.addEventListener('click', () => api.revealFile(file));
    }
  } catch (err) {
    toast(`Export failed: ${esc(err.message)}`, 6000);
  } finally {
    setLoading(null);
  }
}

// ---------- connect dialog ----------
const dlg = $('#connect-dialog');
const form = $('#connect-form');
const field = (name) => form.elements[name];

function setDialect(d, { keepPort = false } = {}) {
  const prev = state.dialect;
  state.dialect = d;
  $$('#dialect-seg button').forEach((b) => b.classList.toggle('active', b.dataset.dialect === d));
  const sqlite = d === 'sqlite';
  $$('.server-only').forEach((e) => { e.hidden = sqlite; });
  $$('.sqlite-only').forEach((e) => { e.hidden = !sqlite; });
  updateMysqlHint();
  if (!keepPort && !sqlite && (!field('port').value || field('port').value === DEFAULT_PORTS[prev])) field('port').value = DEFAULT_PORTS[d];
  field('connectionString').placeholder = d === 'mysql' ? 'mysql://user:password@localhost:3306/dbname' : 'postgres://user:password@localhost:5432/dbname';
  toggleUrl();
}
function updateMysqlHint() {
  $('#mysql-ssl-hint').hidden = !(state.dialect === 'mysql' && field('ssl').value === 'disable');
}
function toggleUrl() {
  const url = field('useUrl').checked && state.dialect !== 'sqlite';
  $$('.url-only').forEach((e) => { e.hidden = !url; });
  $$('.fields-only').forEach((e) => { e.hidden = url || state.dialect === 'sqlite'; });
}
$('#dialect-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setDialect(b.dataset.dialect); });
field('useUrl').addEventListener('change', toggleUrl);
field('ssl').addEventListener('change', updateMysqlHint);
$('#btn-browse').addEventListener('click', async () => {
  const f = await api.pickSqlite().catch(() => null);
  if (f) field('file').value = f;
});

function fillForm(c) {
  state.editing = c ? c.id : null;
  field('name').value = (c && c.name) || '';
  field('host').value = c ? c.host || '' : 'localhost';
  field('port').value = c ? c.port || '' : DEFAULT_PORTS.postgres;
  field('database').value = (c && c.database) || '';
  field('user').value = (c && c.user) || '';
  field('password').value = '';
  field('password').placeholder = c && c.hasSecret ? '(saved, leave blank to use it)' : '';
  field('connectionString').value = '';
  field('connectionString').placeholder = c && c.hasSecret && c.useUrl ? '(saved, leave blank to use it)' : field('connectionString').placeholder;
  field('useUrl').checked = !!(c && c.useUrl);
  field('ssl').value = (c && c.ssl) || 'disable';
  field('file').value = (c && c.file) || '';
  field('remember').checked = !!(c && c.hasSecret);
  setDialect((c && c.dialect) || 'postgres', { keepPort: true });
  renderSavedList();
  $('#connect-error').hidden = true;
}

function renderSavedList() {
  const list = $('#saved-list');
  if (!state.saved.length) { list.innerHTML = '<div class="saved-empty">Connections you use are listed here.</div>'; return; }
  list.innerHTML = state.saved.map((c) => `
    <div class="saved-item${c.id === state.editing ? ' active' : ''}" data-id="${esc(c.id)}">
      <div class="s-main"><div class="s-name">${esc(connLabel(c))}</div>
      <div class="s-sub">${esc(DIALECT_NAMES[c.dialect])}${c.dialect !== 'sqlite' && !c.useUrl ? ` · ${esc(c.user || '')}@${esc(c.host || '')}` : ''}</div></div>
      <button type="button" class="s-del" title="Forget this connection">×</button>
    </div>`).join('');
}
$('#saved-list').addEventListener('click', async (e) => {
  const item = e.target.closest('.saved-item');
  if (!item) return;
  const c = state.saved.find((x) => x.id === item.dataset.id);
  if (e.target.closest('.s-del')) {
    await api.deleteConnection(c.id);
    state.saved = state.saved.filter((x) => x.id !== c.id);
    if (state.editing === c.id) fillForm(null); else renderSavedList();
    return;
  }
  fillForm(c);
});
$('#saved-list').addEventListener('dblclick', (e) => {
  if (e.target.closest('.saved-item') && !e.target.closest('.s-del')) form.requestSubmit();
});
$('#btn-new-conn').addEventListener('click', () => fillForm(null));
$('#btn-cancel').addEventListener('click', () => dlg.close());
$('#btn-back').addEventListener('click', () => showStep('connect'));

function showStep(step) {
  $('#step-connect').hidden = step !== 'connect';
  $('#step-schemas').hidden = step !== 'schemas';
}

async function openConnect() {
  state.saved = await api.listConnections().catch(() => []);
  const current = state.conn && state.saved.find((c) => c.id === state.conn.id);
  fillForm(current || state.saved[0] || null);
  const canEncrypt = await api.canEncrypt().catch(() => false);
  $('#remember-row').title = canEncrypt ? '' : 'Your system has no key store available, so passwords cannot be saved';
  field('remember').disabled = !canEncrypt;
  showStep('connect');
  if (!dlg.open) dlg.showModal();
}

function readForm() {
  const d = state.dialect;
  const c = { id: state.editing || undefined, dialect: d, name: field('name').value.trim() };
  if (d === 'sqlite') { c.file = field('file').value.trim(); return c; }
  c.useUrl = field('useUrl').checked;
  if (c.useUrl) c.connectionString = field('connectionString').value.trim();
  else {
    c.host = field('host').value.trim();
    c.port = field('port').value.trim();
    c.database = field('database').value.trim();
    c.user = field('user').value.trim();
    c.password = field('password').value;
  }
  c.ssl = field('ssl').value;
  return c;
}

let pendingConn = null;
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('#step-connect').hidden) return;
  const conn = readForm();
  if (conn.dialect === 'sqlite' && !conn.file) { showError('#connect-error', 'Choose a SQLite database file.'); return; }
  const btn = $('#btn-do-connect');
  btn.disabled = true;
  btn.textContent = 'Connecting…';
  $('#connect-error').hidden = true;
  try {
    const info = await api.listSchemas(conn);
    pendingConn = conn;
    const saved = state.saved.find((x) => x.id === conn.id);
    showSchemas(info, (saved && saved.lastSchemas) || []);
  } catch (err) {
    showError('#connect-error', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect';
  }
});
function showError(sel, msg) { const el = $(sel); el.textContent = msg; el.hidden = false; }

function showSchemas(info, previous) {
  const names = info.schemas.map((s) => s.name);
  let pre = previous.filter((s) => names.includes(s));
  if (!pre.length) {
    if (pendingConn.dialect === 'mysql' && pendingConn.database && names.includes(pendingConn.database)) pre = [pendingConn.database];
    else if (names.includes('public') && info.schemas.find((s) => s.name === 'public').tables > 0) pre = ['public'];
    else pre = info.schemas.filter((s) => s.tables > 0).map((s) => s.name);
  }
  $('#schema-db-info').textContent = `${info.database ? info.database + ' · ' : ''}${(info.version || '').split(/ on | \(|,/)[0]}`;
  $('#schema-list').innerHTML = info.schemas.map((s) => `
    <label class="schema-item"><input type="checkbox" value="${esc(s.name)}" ${pre.includes(s.name) ? 'checked' : ''}>
      <span class="sname">${esc(s.name)}</span><span class="muted">${s.tables} table${s.tables === 1 ? '' : 's'}</span></label>`).join('')
    || '<div class="no-findings">No schemas visible to this user.</div>';
  $('#schema-error').hidden = true;
  showStep('schemas');
  if (pendingConn.dialect === 'sqlite' && info.schemas.length === 1) build();
}
$('#btn-schemas-all').addEventListener('click', () => $$('#schema-list input').forEach((i) => { i.checked = true; }));
$('#btn-schemas-none').addEventListener('click', () => $$('#schema-list input').forEach((i) => { i.checked = false; }));
$('#btn-build').addEventListener('click', build);

async function build() {
  const schemas = $$('#schema-list input:checked').map((i) => i.value);
  if (!schemas.length) { showError('#schema-error', 'Choose at least one schema.'); return; }
  const btn = $('#btn-build');
  btn.disabled = true;
  btn.textContent = 'Reading schema…';
  try {
    const conn = pendingConn;
    const model = await api.introspect(conn, schemas);
    const saved = await api.saveConnection({ ...conn, lastSchemas: schemas }, field('remember').checked);
    state.conn = { ...conn, id: saved.id };
    state.schemas = schemas;
    dlg.close();
    if (saved.secretWarning) toast(esc(saved.secretWarning), 10000);
    setLoading('Laying out diagram…');
    await loadModel(model);
  } catch (err) {
    showError('#schema-error', err.message);
  } finally {
    setLoading(null);
    btn.disabled = false;
    btn.textContent = 'Build diagram';
  }
}

$('#btn-connect').addEventListener('click', openConnect);
$('#btn-empty-connect').addEventListener('click', openConnect);

// ---------- menu & keyboard ----------
function runCommand(cmd) {
  if (cmd === 'connect') openConnect();
  else if (cmd === 'refresh') refresh();
  else if (cmd === 'layout') runLayout();
  else if (cmd === 'fit') diagram.fit();
  else if (cmd === 'zoomIn') diagram.zoomBy(1.2);
  else if (cmd === 'zoomOut') diagram.zoomBy(1 / 1.2);
  else if (cmd === 'find') { $$('.tab')[0].click(); $('#search').focus(); $('#search').select(); }
  else if (cmd.startsWith('export:') && state.model) doExport(cmd.slice(7));
  else if (cmd === 'fullscreen') api.window.toggleFullscreen();
  else if (cmd === 'exit') api.window.close();
}

// ---------- in-app title bar ----------
const appMenu = $('#app-menu');
function toggleAppMenu(open = appMenu.hidden) {
  appMenu.hidden = !open;
  if (open) {
    for (const b of appMenu.querySelectorAll('[data-needs-model]')) b.disabled = !state.model;
    appMenu.querySelector('button:not(:disabled)').focus();
  }
}
$('#btn-app-menu').addEventListener('click', (e) => { e.stopPropagation(); $('#export-menu').hidden = true; toggleAppMenu(); });
appMenu.addEventListener('click', (e) => {
  const b = e.target.closest('[data-cmd]');
  if (!b || b.disabled) return;
  e.stopPropagation();
  toggleAppMenu(false);
  runCommand(b.dataset.cmd);
});
appMenu.addEventListener('keydown', (e) => {
  const items = [...appMenu.querySelectorAll('button:not(:disabled)')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
});
document.addEventListener('click', () => { appMenu.hidden = true; });

$('#win-min').addEventListener('click', () => api.window.minimize());
$('#win-max').addEventListener('click', () => api.window.toggleMaximize());
$('#win-close').addEventListener('click', () => api.window.close());
async function syncMaximized() {
  const max = await api.window.isMaximized().catch(() => false);
  document.body.classList.toggle('maximized', max);
  $('#win-max').title = max ? 'Restore' : 'Maximize';
  $('#win-max').setAttribute('aria-label', $('#win-max').title);
}
api.window.onResized(syncMaximized);
api.window.onFocusChanged((focused) => document.body.classList.toggle('window-focused', focused));
document.body.classList.toggle('window-focused', document.hasFocus());
syncMaximized();

// Keyboard shortcuts. Handling them here also stops the web view's own
// meaning of these keys (Ctrl+R / F5 reload, Ctrl+F find, Ctrl+P print…).
const SHORTCUTS = {
  'ctrl+o': 'connect', 'ctrl+r': 'refresh', f5: 'refresh', 'ctrl+e': 'export:png', 'ctrl+l': 'layout',
  'ctrl+0': 'fit', 'ctrl+=': 'zoomIn', 'ctrl++': 'zoomIn', 'ctrl+-': 'zoomOut', 'ctrl+f': 'find', f11: 'fullscreen',
};
const BLOCKED = new Set(['ctrl+p', 'ctrl+shift+p', 'ctrl+g', 'ctrl+shift+g', 'ctrl+h', 'ctrl+j', 'ctrl+u', 'ctrl+s', 'ctrl+shift+r', 'ctrl+f5', 'f3', 'f7', 'alt+arrowleft', 'alt+arrowright', 'browserback', 'browserforward']);
document.addEventListener('keydown', (e) => {
  const key = [e.ctrlKey || e.metaKey ? 'ctrl' : '', e.altKey ? 'alt' : '', e.shiftKey ? 'shift' : '', e.key.toLowerCase()].filter(Boolean).join('+');
  if (SHORTCUTS[key]) {
    e.preventDefault();
    const cmd = SHORTCUTS[key];
    if (dataDlg.open && cmd === 'find') dataTable.focus();
    else if (dataDlg.open && cmd === 'refresh') dataTable.reload();
    else if (!modalOpen() || cmd === 'fullscreen') { toggleAppMenu(false); runCommand(cmd); }
    return;
  }
  if (BLOCKED.has(key)) { e.preventDefault(); return; }
  // Alt on its own opens the menu, like a native menu bar
  if (e.key === 'Alt' && !e.repeat) { e.preventDefault(); altAlone = true; }
  else altAlone = false;
  if (e.key === 'Escape' && !appMenu.hidden) { e.stopImmediatePropagation(); toggleAppMenu(false); $('#btn-app-menu').focus(); }
});
let altAlone = false;
document.addEventListener('keyup', (e) => {
  if (e.key === 'Alt' && altAlone && !modalOpen()) { e.preventDefault(); toggleAppMenu(); }
  altAlone = false;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !modalOpen()) {
    if (document.activeElement === $('#search')) { $('#search').value = ''; state.search = ''; renderSidebar(); $('#search').blur(); }
    else diagram.select(null);
  }
});

// ---------- start ----------
(async function init() {
  try { Object.assign(state.prefs, await api.loadPrefs()); } catch { /* defaults */ }
  $('#sel-display').value = state.prefs.displayMode;
  $('#chk-types').checked = state.prefs.showTypes;
  $('#sel-layout').value = state.prefs.layout;
  diagram.options.displayMode = state.prefs.displayMode;
  diagram.options.showTypes = state.prefs.showTypes;
  applyTheme();

  // Development only: connect automatically and take a screenshot
  const dev = await api.devConfig().catch(() => null);
  if (dev && dev.openDialog) {
    await openConnect();
    await new Promise((r) => setTimeout(r, 500));
    await api.devDone();
  } else if (dev) {
    try {
      if (dev.theme) { state.prefs.theme = dev.theme; applyTheme(); }
      if (dev.displayMode) diagram.setOptions({ displayMode: dev.displayMode });
      state.conn = dev.conn;
      state.schemas = dev.schemas;
      const model = await api.introspect(dev.conn, dev.schemas);
      await loadModel(model);
      if (dev.relayout) await diagram.autoLayout(state.prefs.layout);
      if (dev.select) revealTable(dev.select);
      if (dev.tab) $$('.tab').find((t) => t.dataset.tab === dev.tab).click();
      if (dev.exportCheck) {
        const visible = diagram.visibleTables().map((t) => t.id);
        window.__exports = { mermaid: toMermaid(model, visible), dbml: toDbml(model, visible), markdown: toMarkdown(model, visible, state.findings), svg: diagram.exportSvg().svg.length, png: (await diagram.exportPng(1)).length };
        console.log('EXPORTS ' + JSON.stringify(window.__exports));
      }
    } catch (err) {
      console.log('DEV ERROR ' + err.message);
      toast(esc(err.message), 10000);
    }
    let png = null;
    let note = window.__exports ? `exports: mermaid ${window.__exports.mermaid.length}, dbml ${window.__exports.dbml.length}, md ${window.__exports.markdown.length}, svg ${window.__exports.svg} chars` : '';
    if (dev.pngOut) png = await diagram.exportPng(2);
    if (dev.data) {
      const t0 = performance.now();
      await openData(dev.data.table);
      const r = {};
      r.first = { ms: Math.round(performance.now() - t0), rows: dataTable.rows.length, total: dataTable.total, columns: dataTable.columns.length, error: dataTable.error };
      if (dev.data.page) { await new Promise((ok) => { dataTable.goTo(dev.data.page - 1); setTimeout(ok, 1500); }); r.page = { page: dataTable.page + 1, firstRowNum: $('#data-table tbody td').textContent, rows: dataTable.rows.length }; }
      if (dev.data.search) {
        const input = $('#data-table .dt-search');
        input.value = dev.data.search;
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise((ok) => setTimeout(ok, 1500));
        r.search = { total: dataTable.total, rows: dataTable.rows.length, marks: $$('#data-table mark').length, message: $('#data-table .dt-message').hidden ? '' : $('#data-table .dt-message').textContent };
      }
      if (dev.data.ui) {
        dataDlg.close();
        const u = {};
        const key = (k, opts = {}) => { const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }); (document.activeElement || document).dispatchEvent(ev); return ev; };
        revealTable(dev.data.table);
        $('#details-body [data-act="data"]').click();
        await new Promise((ok) => setTimeout(ok, 1200));
        u.buttonOpens = dataDlg.open && dataTable.rows.length > 0;
        $('#btn-data-close').focus();
        key('f', { ctrlKey: true }); u.ctrlF_focusesSearch = document.activeElement === $('#data-table .dt-search');
        const search = $('#data-table .dt-search');
        search.value = 'x';
        const esc1 = key('Escape'); u.escClearsSearch = search.value === '' && esc1.defaultPrevented && dataDlg.open;
        const before = dataTable.seq; key('r', { ctrlKey: true }); u.ctrlR_reloads = dataTable.seq === before + 1;
        await new Promise((ok) => setTimeout(ok, 800));
        u.appMenuStaysClosed = (document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', bubbles: true })), document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', bubbles: true })), $('#app-menu').hidden);
        dataDlg.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await new Promise((ok) => setTimeout(ok, 50));
        u.backdropCloses = !dataDlg.open && dataTable.rows.length === 0;
        u.selectionKept = !$('#details').hidden;
        note += ' | data-ui ' + JSON.stringify(u);
        if (dev.data.reopen) await openData(dev.data.table);
      }
      note += ' | data ' + JSON.stringify(r);
    }
    if (dev.ui === 'menu') { $('#btn-app-menu').click(); }
    if (dev.ui === 'maximize') {
      const before = await api.window.isMaximized();
      $('#win-max').click();
      await new Promise((r) => setTimeout(r, 800));
      note += ` | maximized before=${before} after=${await api.window.isMaximized()} restoreIcon=${getComputedStyle($('#win-max .icon-restore')).display !== 'none'} title=${$('#win-max').title}`;
    }
    if (dev.ui === 'keys') {
      let reloads = 0;
      window.addEventListener('beforeunload', () => { reloads++; });
      const fire = (key, opts = {}) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts }));
      const results = {};
      const ev1 = new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(ev1); results.ctrlR_prevented = ev1.defaultPrevented;
      await new Promise((r) => setTimeout(r, 1200));
      results.toast = $('#toast').hidden ? '' : $('#toast').textContent;
      fire('f', { ctrlKey: true }); results.ctrlF_focusesSearch = document.activeElement === $('#search');
      $('#search').blur();
      const evp = new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(evp); results.ctrlP_blocked = evp.defaultPrevented;
      const z = diagram.view.k; fire('=', { ctrlKey: true }); results.ctrlEquals_zooms = diagram.view.k > z;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', bubbles: true, cancelable: true }));
      results.altOpensMenu = !$('#app-menu').hidden;
      fire('Escape'); results.escClosesMenu = $('#app-menu').hidden;
      results.reloads = reloads;
      note += ' | keys ' + JSON.stringify(results);
    }
    if (dev.rememberTest) {
      try {
        const saved = await api.saveConnection({ ...dev.conn, name: 'dberd dev test' }, true);
        const listed = (await api.listConnections()).find((c) => c.id === saved.id);
        const info = await api.listSchemas({ ...dev.conn, id: saved.id, password: '', connectionString: '' });
        await api.deleteConnection(saved.id);
        let afterDelete = 'still works';
        try { await api.listSchemas({ ...dev.conn, id: saved.id, password: '' }); } catch (e) { afterDelete = 'refused: ' + e.message; }
        note += ` | remember: hasSecret=${listed && listed.hasSecret}, stored-password connect ok (${info.schemas.length} schemas), password in connections.json=${JSON.stringify(listed).includes(dev.conn.password || '§')}, after delete ${afterDelete}`;
      } catch (e) { note += ' | remember test failed: ' + e.message; }
    }
    await new Promise((r) => setTimeout(r, 700));
    await api.devDone(png, note);
    if (dev.ui === 'close') { await new Promise((r) => setTimeout(r, 1500)); $('#win-close').click(); }
  }
})();
