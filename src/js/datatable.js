// A simple data table: one search box that matches any column, the rows of
// the current page, and a pager underneath. Rows are fetched a page at a time
// through `load({ search, offset, limit, count })`, which resolves to
// `{ columns, rows, total }` (total only when count is true).

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const NUMERIC = /^(tiny|small|medium|big)?int|integer|serial|numeric|decimal|real|double|float|money|number/i;
const PAGE_SIZES = [25, 50, 100, 250];

// Wraps case-insensitive matches of `needle` in <mark>, escaping the rest
function highlight(text, needle) {
  if (!needle) return esc(text);
  const lower = text.toLowerCase();
  const n = needle.toLowerCase();
  if (lower.length !== text.length) return esc(text); // case mapping changed lengths
  let out = '';
  let from = 0;
  for (let i = lower.indexOf(n); i !== -1 && n; i = lower.indexOf(n, from)) {
    out += esc(text.slice(from, i)) + '<mark>' + esc(text.slice(i, i + n.length)) + '</mark>';
    from = i + n.length;
  }
  return out + esc(text.slice(from));
}

export class DataTable {
  constructor(root, { pageSize = 50 } = {}) {
    this.root = root;
    this.pageSize = pageSize;
    this.seq = 0;
    root.classList.add('dt');
    root.innerHTML = `
      <div class="dt-bar">
        <input type="search" class="dt-search" placeholder="Search all columns…" spellcheck="false" aria-label="Search all columns">
      </div>
      <div class="dt-scroll">
        <table class="dt-table"><thead></thead><tbody></tbody></table>
        <div class="dt-message" hidden></div>
        <div class="dt-loading" hidden><div class="spinner"></div></div>
      </div>
      <div class="dt-pager">
        <span class="dt-range"></span>
        <label class="dt-size">Rows per page
          <select>${PAGE_SIZES.map((n) => `<option value="${n}">${n}</option>`).join('')}</select>
        </label>
        <div class="dt-pages">
          <button class="btn icon small" data-page="first" title="First page" aria-label="First page"><svg viewBox="0 0 24 24"><path d="M17 18l-6-6 6-6M7 6v12"/></svg></button>
          <button class="btn icon small" data-page="prev" title="Previous page" aria-label="Previous page"><svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg></button>
          <span>Page <input type="number" class="dt-page" min="1" value="1" aria-label="Page number"> of <span class="dt-count">1</span></span>
          <button class="btn icon small" data-page="next" title="Next page" aria-label="Next page"><svg viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg></button>
          <button class="btn icon small" data-page="last" title="Last page" aria-label="Last page"><svg viewBox="0 0 24 24"><path d="M7 18l6-6-6-6M17 6v12"/></svg></button>
        </div>
      </div>`;
    this.el = {
      search: root.querySelector('.dt-search'),
      scroll: root.querySelector('.dt-scroll'),
      thead: root.querySelector('thead'),
      tbody: root.querySelector('tbody'),
      message: root.querySelector('.dt-message'),
      loading: root.querySelector('.dt-loading'),
      range: root.querySelector('.dt-range'),
      size: root.querySelector('.dt-size select'),
      page: root.querySelector('.dt-page'),
      count: root.querySelector('.dt-count'),
    };
    this.el.size.value = String(pageSize);

    let timer = null;
    this.el.search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => this.setSearch(this.el.search.value), 300);
    });
    this.el.search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { clearTimeout(timer); this.setSearch(this.el.search.value); }
      // Escape clears a filled search box instead of closing the dialog
      if (e.key === 'Escape' && this.el.search.value) {
        e.preventDefault();
        e.stopPropagation();
        clearTimeout(timer);
        this.el.search.value = '';
        this.setSearch('');
      }
    });
    this.el.size.addEventListener('change', () => {
      const first = this.page * this.pageSize;
      this.pageSize = Number(this.el.size.value);
      this.goTo(Math.floor(first / this.pageSize));
    });
    root.querySelector('.dt-pages').addEventListener('click', (e) => {
      const b = e.target.closest('[data-page]');
      if (!b || b.disabled) return;
      const last = this.pageCount() - 1;
      this.goTo({ first: 0, prev: this.page - 1, next: this.page + 1, last }[b.dataset.page]);
    });
    this.el.page.addEventListener('change', () => this.goTo(Number(this.el.page.value) - 1));
    this.el.page.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.goTo(Number(this.el.page.value) - 1); });
  }

  /** Shows a new table: `columns` is model metadata used to decorate headers. */
  open({ load, columns = [] }) {
    this.load = load;
    this.meta = new Map(columns.map((c) => [c.name, c]));
    this.search = '';
    this.page = 0;
    this.total = null;
    this.columns = [];
    this.rows = [];
    this.el.search.value = '';
    this.el.thead.innerHTML = '';
    this.el.tbody.innerHTML = '';
    return this.fetch(true);
  }

  /** Forgets the rows (when the dialog closes) and ignores replies in flight. */
  clear() {
    this.seq++;
    this.rows = [];
    this.el.thead.innerHTML = '';
    this.el.tbody.innerHTML = '';
  }

  focus() { this.el.search.focus(); }
  reload() { return this.fetch(true); }
  pageCount() { return Math.max(1, Math.ceil((this.total || 0) / this.pageSize)); }

  setSearch(text) {
    if (text.trim() === this.search) return;
    this.search = text.trim();
    this.page = 0;
    this.fetch(true);
  }

  goTo(page) {
    if (!Number.isFinite(page)) return;
    const p = Math.min(Math.max(0, Math.trunc(page)), this.pageCount() - 1);
    if (p === this.page && this.rows.length) { this.renderPager(); return; }
    this.page = p;
    this.fetch(false);
  }

  async fetch(count) {
    if (!this.load) return;
    const seq = ++this.seq;
    const spin = setTimeout(() => { if (seq === this.seq) this.el.loading.hidden = false; }, 150);
    try {
      const res = await this.load({ search: this.search, offset: this.page * this.pageSize, limit: this.pageSize, count: count || this.total == null });
      if (seq !== this.seq) return;
      if (res.total != null) this.total = res.total;
      this.columns = res.columns;
      this.rows = res.rows;
      this.error = null;
      // The table may have shrunk since the count: step back to the real last page
      if (!this.rows.length && this.page > 0 && this.page >= this.pageCount()) { this.goTo(this.pageCount() - 1); return; }
    } catch (err) {
      if (seq !== this.seq) return;
      this.error = err.message || String(err);
      this.rows = [];
    } finally {
      clearTimeout(spin);
      if (seq === this.seq) this.el.loading.hidden = true;
    }
    this.render();
  }

  render() {
    const { thead, tbody, message, scroll } = this.el;
    const numeric = this.columns.map((name) => NUMERIC.test((this.meta.get(name) || {}).type || ''));
    thead.innerHTML = `<tr><th class="dt-rownum">#</th>${this.columns.map((name, i) => {
      const c = this.meta.get(name);
      const tags = c ? `${c.pk ? '<span class="tag pk">PK</span>' : ''}${c.fk ? '<span class="tag fk">FK</span>' : ''}` : '';
      return `<th class="${numeric[i] ? 'num' : ''}" title="${esc(c ? `${name}: ${c.type}` : name)}"><div class="dt-colname">${tags}${esc(name)}</div>${c ? `<div class="dt-coltype">${esc(c.type)}</div>` : ''}</th>`;
    }).join('')}</tr>`;

    const first = this.page * this.pageSize;
    tbody.innerHTML = this.rows.map((row, r) => `<tr><td class="dt-rownum">${(first + r + 1).toLocaleString()}</td>${row.map((v, i) => (v == null
      ? `<td class="dt-null${numeric[i] ? ' num' : ''}">NULL</td>`
      : `<td class="${numeric[i] ? 'num' : ''}" title="${esc(v.length > 400 ? v.slice(0, 400) + '…' : v)}">${highlight(v, this.search)}</td>`)).join('')}</tr>`).join('');

    message.hidden = !(this.error || !this.rows.length);
    message.classList.toggle('error', !!this.error);
    message.textContent = this.error
      ? this.error
      : this.search ? `No rows contain “${this.search}”.` : 'This table has no rows.';
    scroll.scrollTop = 0;
    this.renderPager();
  }

  renderPager() {
    const pages = this.pageCount();
    const first = this.page * this.pageSize;
    const total = this.total || 0;
    this.el.range.textContent = this.error ? '' : total
      ? `${(first + 1).toLocaleString()}–${(first + this.rows.length).toLocaleString()} of ${total.toLocaleString()} ${this.search ? 'matching rows' : 'rows'}`
      : '0 rows';
    this.el.page.value = String(this.page + 1);
    this.el.page.max = String(pages);
    this.el.count.textContent = pages.toLocaleString();
    const at = (name) => this.root.querySelector(`[data-page="${name}"]`);
    at('first').disabled = at('prev').disabled = this.page <= 0;
    at('next').disabled = at('last').disabled = this.page >= pages - 1;
  }
}
