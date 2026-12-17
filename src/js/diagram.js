// Interactive ER diagram drawn as SVG: tables as boxes, relationships as
// curves with crow's-foot ends anchored to the key columns. Supports pan,
// zoom, dragging tables, selection highlighting and automatic layout (ELK).

const NS = 'http://www.w3.org/2000/svg';
const HEADER = 32;
const ROW = 22;
const PAD_BOTTOM = 6;
const MIN_W = 170;
const MAX_W = 460;
const TAG_W = 42;
const STUB = 24;

const SANS = '"Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';
const MONO = '"Cascadia Mono", Consolas, "SF Mono", Menlo, monospace';
const F_TITLE = `600 13px ${SANS}`;
const F_SCHEMA = `11px ${SANS}`;
const F_COL = `12px ${SANS}`;
const F_COL_KEY = `600 12px ${SANS}`;
const F_TYPE = `11px ${MONO}`;

export const SCHEMA_COLORS = ['#3b63c4', '#2f8a68', '#b0582a', '#8a4fc0', '#b8435e', '#2a7f9e', '#7a7a26', '#5b6b84'];
const VIEW_COLOR = '#6b7385';

// Lives inside the <svg>, so an exported SVG file looks exactly like the screen.
const DIAGRAM_CSS = `
.erd { --bg:#fafbfc; --grid:#dde1e7; --node:#ffffff; --border:#d3d8e0; --text:#1c2230; --muted:#6b7385;
  --alt:#f6f7f9; --edge:#8d96a8; --hl:#3563e9; --pk:#b77f00; --fk:#3563e9; --uq:#8a4fd8; --head-text:#ffffff; }
.erd.dark { --bg:#16181d; --grid:#272b33; --node:#1e2129; --border:#353a46; --text:#e4e7ed; --muted:#8e96a6;
  --alt:#22262f; --edge:#6e778a; --hl:#7096ff; --pk:#e9b949; --fk:#86a6ff; --uq:#bb97f4; --head-text:#ffffff; }
.erd text { font-family: ${SANS}; fill: var(--text); dominant-baseline: central; }
.erd .node-body { fill: var(--node); stroke: var(--border); stroke-width: 1; }
.erd .node.view .node-body { stroke-dasharray: 5 3; }
.erd .node.selected .node-body { stroke: var(--hl); stroke-width: 2.5; }
.erd .node.related .node-body { stroke: var(--hl); stroke-width: 1.5; }
.erd .node-title { font: ${F_TITLE}; fill: var(--head-text); }
.erd .node-schema { font: ${F_SCHEMA}; fill: var(--head-text); opacity: .75; }
.erd .row-alt { fill: var(--alt); }
.erd .col { font: ${F_COL}; }
.erd .col.key { font: ${F_COL_KEY}; }
.erd .ctype { font: ${F_TYPE}; fill: var(--muted); }
.erd .tag { font: 700 9px ${SANS}; letter-spacing: .02em; }
.erd .tag.pk { fill: var(--pk); }
.erd .tag.fk { fill: var(--fk); }
.erd .tag.uq { fill: var(--uq); }
.erd .more { font: italic 11px ${SANS}; fill: var(--muted); }
.erd .edge .line, .erd .edge .marks { fill: none; stroke: var(--edge); stroke-width: 1.4; }
.erd .edge .circles { fill: var(--bg); stroke: var(--edge); stroke-width: 1.4; }
.erd .edge.optional .line { stroke-dasharray: 6 4; }
.erd .edge .hit { fill: none; stroke: transparent; stroke-width: 12; }
.erd .edge:hover .line, .erd .edge:hover .marks, .erd .edge.hl .line, .erd .edge.hl .marks { stroke: var(--hl); stroke-width: 2; }
.erd .edge:hover .circles, .erd .edge.hl .circles { stroke: var(--hl); stroke-width: 2; }
.erd .edge.dim { opacity: .18; }
.erd .node.dim { opacity: .45; }
.erd .node { cursor: pointer; }
.erd .grid-dot { fill: var(--grid); }
`;

let measureCtx;
function measure(text, font) {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}
function truncate(text, font, maxW) {
  if (measure(text, font) <= maxW) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(text.slice(0, mid) + '…', font) <= maxW) lo = mid; else hi = mid - 1;
  }
  return text.slice(0, lo) + '…';
}

// Shorter spellings of common PostgreSQL types, for the drawing only
export function shortType(type) {
  return String(type || '')
    .replace(/^timestamp\((\d+)\) with time zone$/i, 'timestamptz($1)')
    .replace(/^timestamp with time zone$/i, 'timestamptz')
    .replace(/^timestamp\((\d+)\) without time zone$/i, 'timestamp($1)')
    .replace(/^timestamp without time zone$/i, 'timestamp')
    .replace(/^time with time zone$/i, 'timetz')
    .replace(/^time without time zone$/i, 'time')
    .replace(/^character varying/i, 'varchar')
    .replace(/^character\(/i, 'char(')
    .replace(/^double precision$/i, 'float8')
    .replace(/^bit varying/i, 'varbit');
}

function el(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  if (attrs) for (const k in attrs) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}

export class Diagram {
  constructor(svg, handlers = {}) {
    this.svg = svg;
    this.handlers = handlers;
    this.model = null;
    this.positions = new Map();
    this.hidden = new Set();
    this.options = { displayMode: 'all', showTypes: true, dark: false };
    this.view = { x: 40, y: 40, k: 1 };
    this.selection = null;
    this.hover = null;
    this.geom = new Map();
    this.nodeEls = new Map();
    this.edgeEls = [];
    this.schemaColor = new Map();
    this.elk = typeof ELK !== 'undefined' ? new ELK() : null;
    this._setup();
  }

  // ---------- public API ----------
  setModel(model) {
    this.model = model;
    this.tableById = new Map(model.tables.map((t) => [t.id, t]));
    this.schemaColor = new Map(model.schemas.map((s, i) => [s, SCHEMA_COLORS[i % SCHEMA_COLORS.length]]));
    this.multiSchema = new Set(model.tables.map((t) => t.schema)).size > 1;
    this.selection = null;
    this.render();
  }
  setOptions(opts) { Object.assign(this.options, opts); this.render(); }
  setHidden(set) { this.hidden = new Set(set); this.render(); }
  isVisible(id) { return this.tableById && this.tableById.has(id) && !this.hidden.has(id); }
  visibleTables() { return this.model ? this.model.tables.filter((t) => !this.hidden.has(t.id)) : []; }
  getPositions() { return Object.fromEntries(this.positions); }
  setPositions(obj) { this.positions = new Map(Object.entries(obj || {})); }
  hasPositionsFor(ids) { return ids.every((id) => this.positions.has(id)); }

  visibleRelations() {
    if (!this.model) return [];
    return this.model.relations.map((r, i) => ({ r, i })).filter(({ r }) => this.isVisible(r.from) && this.isVisible(r.to));
  }

  // Columns drawn for a table in the current display mode
  columnsFor(t) {
    if (this.options.displayMode === 'names') return [];
    if (this.options.displayMode === 'keys') return t.columns.filter((c) => c.pk || c.fk || c.unique);
    return t.columns;
  }

  sizeOf(t) {
    const cols = this.columnsFor(t);
    let w = measure(t.name, F_TITLE) + 28;
    if (this.multiSchema) w += measure(t.schema, F_SCHEMA) + 14;
    for (const c of cols) {
      let rw = TAG_W + measure(c.name, c.pk || c.fk ? F_COL_KEY : F_COL) + 14;
      if (this.options.showTypes) rw += 18 + measure(this.typeLabel(c), F_TYPE);
      w = Math.max(w, rw);
    }
    w = Math.min(MAX_W, Math.max(MIN_W, Math.ceil(w)));
    const h = HEADER + (cols.length ? cols.length * ROW + PAD_BOTTOM : 0);
    return { w, h, cols };
  }

  typeLabel(c) { return shortType(c.type) + (c.nullable ? '?' : ''); }

  async autoLayout(kind = 'layered-right') {
    const tables = this.visibleTables();
    if (!tables.length) return;
    if (!this.elk) throw new Error('Layout engine (elkjs) failed to load');
    const sizes = new Map(tables.map((t) => [t.id, this.sizeOf(t)]));
    const seen = new Set();
    const edges = [];
    for (const { r, i } of this.visibleRelations()) {
      if (r.from === r.to) continue;
      const key = `${r.to}>${r.from}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ id: `e${i}`, sources: [r.to], targets: [r.from] });
    }
    const common = {
      'elk.spacing.componentComponent': '80',
      'elk.separateConnectedComponents': 'true',
      'elk.aspectRatio': String(Math.max(1.2, (this.svg.clientWidth || 1600) / (this.svg.clientHeight || 900))),
    };
    const layoutOptions = kind === 'compact'
      ? { ...common, 'elk.algorithm': 'rectpacking', 'elk.spacing.nodeNode': '50' }
      : {
          ...common,
          'elk.algorithm': 'layered',
          'elk.direction': kind === 'layered-down' ? 'DOWN' : 'RIGHT',
          'elk.spacing.nodeNode': '50',
          'elk.layered.spacing.nodeNodeBetweenLayers': '110',
          'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
          'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
          'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
          'elk.edgeRouting': 'SPLINES',
        };
    const graph = {
      id: 'root',
      layoutOptions,
      children: tables.map((t) => ({ id: t.id, width: sizes.get(t.id).w, height: sizes.get(t.id).h })),
      edges: kind === 'compact' ? [] : edges,
    };
    const result = await this.elk.layout(graph);
    for (const n of result.children) this.positions.set(n.id, { x: Math.round(n.x), y: Math.round(n.y) });
    this.render();
    this.fit();
  }

  // Puts tables that have no saved position below the existing drawing
  placeMissing() {
    const missing = this.visibleTables().filter((t) => !this.positions.has(t.id));
    if (!missing.length) return false;
    const box = this.bounds(true);
    let x = box ? box.x : 0;
    let y = box ? box.y + box.h + 80 : 0;
    let rowH = 0;
    const maxW = box ? Math.max(box.w, 1200) : 1600;
    for (const t of missing) {
      const s = this.sizeOf(t);
      if (box && x + s.w > box.x + maxW) { x = box.x; y += rowH + 50; rowH = 0; }
      this.positions.set(t.id, { x, y });
      x += s.w + 50;
      rowH = Math.max(rowH, s.h);
    }
    return true;
  }

  bounds(onlyPlaced = false) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const t of this.visibleTables()) {
      const p = this.positions.get(t.id);
      if (!p) { if (onlyPlaced) continue; else continue; }
      const g = this.geom.get(t.id) || this.sizeOf(t);
      minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + g.w); maxY = Math.max(maxY, p.y + g.h);
    }
    if (minX === Infinity) return null;
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }

  fit() {
    const b = this.bounds();
    if (!b) return;
    const W = this.svg.clientWidth, H = this.svg.clientHeight, pad = 40;
    const k = Math.min(1.25, Math.max(0.08, Math.min((W - pad * 2) / b.w, (H - pad * 2) / b.h)));
    this.view = { k, x: (W - b.w * k) / 2 - b.x * k, y: (H - b.h * k) / 2 - b.y * k };
    this._applyView();
  }

  zoomBy(f, cx = this.svg.clientWidth / 2, cy = this.svg.clientHeight / 2) {
    const k = Math.min(3, Math.max(0.08, this.view.k * f));
    const r = k / this.view.k;
    this.view = { k, x: cx - (cx - this.view.x) * r, y: cy - (cy - this.view.y) * r };
    this._applyView();
  }

  centerOn(id) {
    const p = this.positions.get(id);
    const g = this.geom.get(id);
    if (!p || !g) return;
    const k = Math.max(this.view.k, 0.8);
    const W = this.svg.clientWidth, H = this.svg.clientHeight;
    const target = { k, x: W / 2 - (p.x + g.w / 2) * k, y: H / 2 - (p.y + Math.min(g.h, H / k * 0.8) / 2) * k };
    const from = { ...this.view };
    const t0 = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - t0) / 260);
      const e = 1 - Math.pow(1 - t, 3);
      this.view = { k: from.k + (target.k - from.k) * e, x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e };
      this._applyView();
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  select(sel, { silent = false } = {}) {
    this.selection = sel;
    this._applyHighlight();
    if (!silent && this.handlers.onSelect) this.handlers.onSelect(sel);
  }

  // ---------- rendering ----------
  render() {
    const svg = this.svg;
    svg.textContent = '';
    svg.setAttribute('class', `erd${this.options.dark ? ' dark' : ''}`);
    const defs = el('defs', null, svg);
    el('style', null, defs).textContent = DIAGRAM_CSS;
    const pattern = el('pattern', { id: 'sl-grid', width: 22, height: 22, patternUnits: 'userSpaceOnUse' }, defs);
    el('circle', { cx: 1, cy: 1, r: 1, class: 'grid-dot' }, pattern);
    this.gridPattern = pattern;
    el('rect', { class: 'grid-bg', width: '100%', height: '100%', fill: 'url(#sl-grid)' }, svg);
    this.viewport = el('g', { class: 'viewport' }, svg);
    this.edgeLayer = el('g', { class: 'edges' }, this.viewport);
    this.nodeLayer = el('g', { class: 'nodes' }, this.viewport);
    this.geom.clear();
    this.nodeEls.clear();
    this.edgeEls = [];
    if (!this.model) { this._applyView(); return; }

    for (const t of this.visibleTables()) {
      if (!this.positions.has(t.id)) continue;
      this._renderNode(t);
    }
    for (const { r, i } of this.visibleRelations()) {
      if (!this.geom.has(r.from) || !this.geom.has(r.to)) continue;
      const g = el('g', { class: `edge${r.parentOptional ? ' optional' : ''}`, 'data-index': i }, this.edgeLayer);
      el('title', null, g).textContent =
        `${r.from}(${r.fromColumns.join(', ')}) → ${r.to}(${r.toColumns.join(', ')})\n${r.name}\nON DELETE ${r.onDelete}`;
      const hit = el('path', { class: 'hit' }, g);
      const line = el('path', { class: 'line' }, g);
      const marks = el('path', { class: 'marks' }, g);
      const circles = el('path', { class: 'circles' }, g);
      const entry = { r, i, g, hit, line, marks, circles };
      this.edgeEls.push(entry);
      this._routeEdge(entry);
    }
    this._applyView();
    this._applyHighlight();
  }

  _renderNode(t) {
    const p = this.positions.get(t.id);
    const { w, h, cols } = this.sizeOf(t);
    this.geom.set(t.id, { w, h, cols });
    const g = el('g', { class: `node${t.kind !== 'table' ? ' view' : ''}`, 'data-id': t.id, transform: `translate(${p.x},${p.y})` }, this.nodeLayer);
    this.nodeEls.set(t.id, g);
    el('rect', { class: 'node-body', width: w, height: h, rx: 6 }, g);
    const color = t.kind !== 'table' ? VIEW_COLOR : this.schemaColor.get(t.schema) || SCHEMA_COLORS[0];
    const r = 6;
    const headH = cols.length ? HEADER : h;
    const d = cols.length
      ? `M0.5,${HEADER} V${r} Q0.5,0.5 ${r},0.5 H${w - r} Q${w - 0.5},0.5 ${w - 0.5},${r} V${HEADER} Z`
      : `M0.5,${r} Q0.5,0.5 ${r},0.5 H${w - r} Q${w - 0.5},0.5 ${w - 0.5},${r} V${h - r} Q${w - 0.5},${h - 0.5} ${w - r},${h - 0.5} H${r} Q0.5,${h - 0.5} 0.5,${h - r} Z`;
    el('path', { d, fill: color }, g);
    let titleMax = w - 24;
    if (this.multiSchema) {
      const sw = measure(t.schema, F_SCHEMA);
      el('text', { class: 'node-schema', x: w - 10, y: headH / 2, 'text-anchor': 'end' }, g).textContent = t.schema;
      titleMax -= sw + 12;
    }
    const title = el('text', { class: 'node-title', x: 12, y: headH / 2 }, g);
    title.textContent = truncate(t.name, F_TITLE, titleMax);
    if (t.kind !== 'table') title.textContent = truncate(`${t.name}`, F_TITLE, titleMax);

    cols.forEach((c, idx) => {
      const y = HEADER + idx * ROW;
      if (idx % 2 === 1) el('rect', { class: 'row-alt', x: 1, y, width: w - 2, height: ROW }, g);
      const cy = y + ROW / 2;
      let tx = 8;
      if (c.pk) { el('text', { class: 'tag pk', x: tx, y: cy }, g).textContent = 'PK'; tx += 16; }
      if (c.fk) { el('text', { class: 'tag fk', x: tx, y: cy }, g).textContent = 'FK'; tx += 16; }
      if (!c.pk && !c.fk && c.unique) el('text', { class: 'tag uq', x: tx, y: cy }, g).textContent = 'UQ';
      const isKey = c.pk || c.fk;
      const font = isKey ? F_COL_KEY : F_COL;
      let nameMax = w - TAG_W - 10;
      let typeText = '';
      if (this.options.showTypes) {
        typeText = this.typeLabel(c);
        const avail = Math.max(50, w - TAG_W - 10 - Math.min(measure(c.name, font), (w - TAG_W) * 0.55) - 18);
        typeText = truncate(typeText, F_TYPE, avail);
        nameMax = w - TAG_W - 10 - measure(typeText, F_TYPE) - 14;
      }
      el('text', { class: `col${isKey ? ' key' : ''}`, x: TAG_W, y: cy }, g).textContent = truncate(c.name, font, nameMax);
      if (typeText) el('text', { class: 'ctype', x: w - 10, y: cy, 'text-anchor': 'end' }, g).textContent = typeText;
    });
  }

  _rowY(tableId, colName) {
    const g = this.geom.get(tableId);
    const idx = g.cols.findIndex((c) => c.name === colName);
    return idx < 0 ? Math.min(HEADER, g.h) / 2 : HEADER + idx * ROW + ROW / 2;
  }

  _routeEdge(entry) {
    const { r } = entry;
    const pc = this.positions.get(r.from), gc = this.geom.get(r.from);
    const pp = this.positions.get(r.to), gp = this.geom.get(r.to);
    const yc = pc.y + this._rowY(r.from, r.fromColumns[0]);
    let yp = pp.y + this._rowY(r.to, r.toColumns[0]);
    let s1, s2; // +1 = right side, -1 = left side
    const gap = 40;
    if (r.from === r.to) { s1 = 1; s2 = 1; }
    else if (pc.x + gc.w + gap <= pp.x) { s1 = 1; s2 = -1; }
    else if (pp.x + gp.w + gap <= pc.x) { s1 = -1; s2 = 1; }
    else {
      const left = Math.abs(pc.x - pp.x), right = Math.abs(pc.x + gc.w - (pp.x + gp.w));
      s1 = s2 = right <= left ? 1 : -1;
    }
    const x1 = s1 > 0 ? pc.x + gc.w : pc.x;
    const x2 = s2 > 0 ? pp.x + gp.w : pp.x;
    const ax = x1 + s1 * STUB, bx = x2 + s2 * STUB;
    let k;
    if (s1 === s2) {
      const outer = s1 > 0 ? Math.max(ax, bx) : Math.min(ax, bx);
      k = 30 + Math.abs(yc - yp) * 0.12;
      const c1 = outer + s1 * k, c2 = c1;
      let cy1 = yc, cy2 = yp;
      if (Math.abs(yc - yp) < 4) { cy1 -= 30; cy2 -= 30; }
      entry.line.setAttribute('d', `M${x1},${yc} H${ax} C${c1},${cy1} ${c2},${cy2} ${bx},${yp} H${x2}`);
    } else {
      k = Math.max(40, Math.min(Math.abs(bx - ax) / 2, 180));
      entry.line.setAttribute('d', `M${x1},${yc} H${ax} C${ax + s1 * k},${yc} ${bx + s2 * k},${yp} ${bx},${yp} H${x2}`);
    }
    entry.hit.setAttribute('d', entry.line.getAttribute('d'));

    // Crow's foot ends. Child end: zero-or-many (or zero-or-one for 1:1).
    let m = '';
    let c = '';
    const circle = (cx, cy) => `M${cx - 4},${cy} a4,4 0 1,0 8,0 a4,4 0 1,0 -8,0 `;
    if (r.childCardinality === 'many') {
      m += `M${x1 + s1 * 13},${yc} L${x1},${yc - 7} M${x1 + s1 * 13},${yc} L${x1},${yc + 7} `;
    } else {
      m += `M${x1 + s1 * 9},${yc - 7} V${yc + 7} `;
    }
    c += circle(x1 + s1 * 19, yc);
    // Parent end: exactly one (mandatory FK) or zero-or-one (nullable FK)
    m += `M${x2 + s2 * 8},${yp - 7} V${yp + 7} `;
    if (r.parentOptional) c += circle(x2 + s2 * 17, yp);
    else m += `M${x2 + s2 * 14},${yp - 7} V${yp + 7} `;
    entry.marks.setAttribute('d', m);
    entry.circles.setAttribute('d', c);
  }

  _applyView() {
    const { x, y, k } = this.view;
    if (this.viewport) this.viewport.setAttribute('transform', `translate(${x},${y}) scale(${k})`);
    if (this.gridPattern) this.gridPattern.setAttribute('patternTransform', `translate(${x},${y}) scale(${k})`);
    if (this.handlers.onView) this.handlers.onView(this.view);
  }

  _applyHighlight() {
    const sel = this.selection;
    const focus = sel && sel.type === 'table' ? sel.id : this.hover;
    const relSel = sel && sel.type === 'relation' ? sel.index : null;
    const related = new Set();
    for (const e of this.edgeEls) {
      const on = (focus && (e.r.from === focus || e.r.to === focus)) || e.i === relSel;
      e.g.classList.toggle('hl', !!on);
      e.g.classList.toggle('dim', !!sel && !on);
      if (on) { related.add(e.r.from); related.add(e.r.to); }
    }
    for (const [id, g] of this.nodeEls) {
      const selected = sel && sel.type === 'table' && sel.id === id;
      g.classList.toggle('selected', !!selected);
      g.classList.toggle('related', !selected && related.has(id) && !!(sel || this.hover));
      g.classList.toggle('dim', !!sel && !selected && !related.has(id));
    }
    // Raise highlighted edges so they draw over the others
    for (const e of this.edgeEls) if (e.g.classList.contains('hl')) this.edgeLayer.appendChild(e.g);
  }

  // ---------- interaction ----------
  _setup() {
    const svg = this.svg;
    let drag = null;
    svg.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 && ev.button !== 1) return;
      const node = ev.button === 0 ? ev.target.closest('.node') : null;
      const edge = ev.target.closest('.edge');
      drag = { node: node && node.dataset.id, edge: edge && Number(edge.dataset.index), sx: ev.clientX, sy: ev.clientY, moved: false, view: { ...this.view } };
      if (drag.node) drag.start = { ...this.positions.get(drag.node) };
      svg.setPointerCapture(ev.pointerId);
      if (!drag.node) svg.classList.add('panning');
    });
    svg.addEventListener('pointermove', (ev) => {
      if (!drag) {
        const node = ev.target.closest && ev.target.closest('.node');
        const id = node ? node.dataset.id : null;
        if (id !== this.hover) { this.hover = id; this._applyHighlight(); }
        return;
      }
      const dx = ev.clientX - drag.sx, dy = ev.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 3) return;
      drag.moved = true;
      if (drag.node) {
        const p = { x: Math.round(drag.start.x + dx / this.view.k), y: Math.round(drag.start.y + dy / this.view.k) };
        this.positions.set(drag.node, p);
        this.nodeEls.get(drag.node).setAttribute('transform', `translate(${p.x},${p.y})`);
        for (const e of this.edgeEls) if (e.r.from === drag.node || e.r.to === drag.node) this._routeEdge(e);
      } else {
        this.view = { ...drag.view, x: drag.view.x + dx, y: drag.view.y + dy };
        this._applyView();
      }
    });
    const end = () => {
      if (!drag) return;
      svg.classList.remove('panning');
      if (!drag.moved) {
        if (drag.node) this.select({ type: 'table', id: drag.node });
        else if (drag.edge != null && !Number.isNaN(drag.edge)) this.select({ type: 'relation', index: drag.edge });
        else this.select(null);
      } else if (drag.node && this.handlers.onChange) {
        // Keep the dragged table on top
        this.nodeLayer.appendChild(this.nodeEls.get(drag.node));
        this.handlers.onChange('positions');
      }
      drag = null;
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    svg.addEventListener('pointerleave', () => { if (!drag && this.hover) { this.hover = null; this._applyHighlight(); } });
    svg.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const rect = svg.getBoundingClientRect();
      const factor = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015));
      this.zoomBy(factor, ev.clientX - rect.left, ev.clientY - rect.top);
    }, { passive: false });
    svg.addEventListener('dblclick', (ev) => {
      const node = ev.target.closest('.node');
      if (node && this.handlers.onOpen) this.handlers.onOpen(node.dataset.id);
    });
    new ResizeObserver(() => this._applyView()).observe(svg);
  }

  // ---------- export ----------
  exportSvg({ padding = 30 } = {}) {
    const b = this.bounds();
    if (!b) throw new Error('Nothing to export');
    const clone = this.svg.cloneNode(true);
    clone.querySelectorAll('.grid-bg, pattern, .hit, title').forEach((n) => n.remove());
    clone.querySelectorAll('.dim, .hl, .selected, .related').forEach((n) => n.classList.remove('dim', 'hl', 'selected', 'related'));
    const W = Math.ceil(b.w + padding * 2), H = Math.ceil(b.h + padding * 2);
    clone.setAttribute('xmlns', NS);
    clone.setAttribute('width', W);
    clone.setAttribute('height', H);
    clone.setAttribute('viewBox', `0 0 ${W} ${H}`);
    clone.removeAttribute('id');
    clone.removeAttribute('style');
    const vp = clone.querySelector('.viewport');
    vp.setAttribute('transform', `translate(${padding - b.x},${padding - b.y})`);
    const bg = document.createElementNS(NS, 'rect');
    bg.setAttribute('width', '100%');
    bg.setAttribute('height', '100%');
    bg.setAttribute('fill', this.options.dark ? '#16181d' : '#ffffff');
    clone.insertBefore(bg, vp);
    if (!this.options.dark) clone.querySelector('style').textContent += '.erd .edge .circles{fill:#ffffff}';
    return { svg: new XMLSerializer().serializeToString(clone), width: W, height: H };
  }

  async exportPng(scale = 2) {
    const { svg, width, height } = this.exportSvg();
    // Browsers cap canvas size; shrink very large diagrams to fit
    const maxSide = 16000, maxArea = 200e6;
    let s = Math.min(scale, maxSide / width, maxSide / height, Math.sqrt(maxArea / (width * height)));
    s = Math.max(0.1, s);
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    try {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('Could not render the diagram image')); img.src = url; });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(width * s);
      canvas.height = Math.round(height * s);
      const ctx = canvas.getContext('2d');
      ctx.scale(s, s);
      ctx.drawImage(img, 0, 0, width, height);
      return canvas.toDataURL('image/png').split(',')[1];
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}
