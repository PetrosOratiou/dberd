// Schema checks. Each finding: { severity: 'error'|'warn'|'info', rule, title, detail, tableId }

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const isPrefix = (prefix, cols) => prefix.length <= cols.length && prefix.every((c, i) => cols[i] === c);
const normType = (t) => String(t || '').toLowerCase()
  .replace(/\s+/g, ' ')
  .replace(/^int4$|^integer$|^int$/, 'integer')
  .replace(/^int8$|^bigint$/, 'bigint')
  .replace(/^int2$|^smallint$/, 'smallint')
  .replace(/^serial$/, 'integer')
  .replace(/^bigserial$/, 'bigint')
  .replace(/^(\w+) unsigned$/, '$1 unsigned');
const baseType = (t) => normType(t).replace(/\(.*\)/, '').trim();

export function analyze(model) {
  const findings = [];
  const byId = new Map(model.tables.map((t) => [t.id, t]));
  const add = (severity, rule, tableId, title, detail) => findings.push({ severity, rule, tableId, title, detail });
  const label = (id) => {
    const t = byId.get(id);
    return t && new Set(model.tables.map((x) => x.schema)).size > 1 ? id : (t ? t.name : id);
  };

  const incoming = new Map();
  const outgoing = new Map();
  for (const r of model.relations) {
    (outgoing.get(r.from) || outgoing.set(r.from, []).get(r.from)).push(r);
    (incoming.get(r.to) || incoming.set(r.to, []).get(r.to)).push(r);
  }

  for (const t of model.tables) {
    if (t.kind !== 'table') continue;
    const name = label(t.id);

    if (!t.primaryKey.length) {
      add('warn', 'no-primary-key', t.id, `${name} has no primary key`,
        t.uniques.length
          ? `It has a unique constraint (${t.uniques[0].columns.join(', ')}) that could be promoted to the primary key.`
          : 'Rows cannot be identified reliably, which makes updates, replication and ORMs harder.');
    }

    if (t.columns.length > 30) {
      add('info', 'wide-table', t.id, `${name} has ${t.columns.length} columns`, 'Very wide tables are often worth splitting by concern.');
    }

    // Foreign keys whose columns are not the leading columns of any index.
    // MySQL/InnoDB creates such an index automatically, so skip it there.
    if (model.dialect !== 'mysql') {
      for (const r of outgoing.get(t.id) || []) {
        const leads = (ix) => sameSet(ix.columns.slice(0, r.fromColumns.length), r.fromColumns);
        const covered = t.indexes.some((ix) => !ix.partial && leads(ix));
        const partial = !covered && t.indexes.find((ix) => ix.partial && leads(ix));
        if (partial) {
          add('info', 'fk-partial-index', t.id, `Foreign key ${name}(${r.fromColumns.join(', ')}) is only covered by a partial index`,
            `${partial.name} helps queries that match its WHERE clause, but deletes/updates on ${label(r.to)} still scan the rows it leaves out.`);
        } else if (!covered) {
          add('warn', 'fk-without-index', t.id, `Foreign key ${name}(${r.fromColumns.join(', ')}) has no index`,
            `Joins to ${label(r.to)} and deletes/updates on ${label(r.to)} must scan ${name}. Consider: CREATE INDEX ON ${t.schema === 'main' ? '' : t.schema + '.'}${t.name} (${r.fromColumns.join(', ')});`);
        }
      }
    }

    // Type mismatches between the FK column and the column it references
    for (const r of outgoing.get(t.id) || []) {
      const parent = byId.get(r.to);
      if (!parent) continue;
      r.fromColumns.forEach((fc, i) => {
        const a = t.columns.find((c) => c.name === fc);
        const b = parent.columns.find((c) => c.name === r.toColumns[i]);
        if (!a || !b) return;
        if (baseType(a.type) !== baseType(b.type)) {
          add('warn', 'fk-type-mismatch', t.id, `Type mismatch on ${name}.${fc}`,
            `${name}.${fc} is ${a.type} but ${label(r.to)}.${b.name} is ${b.type}. Comparisons may need casts and can skip indexes.`);
        } else if (normType(a.type) !== normType(b.type)) {
          add('info', 'fk-length-mismatch', t.id, `Length differs on ${name}.${fc}`,
            `${name}.${fc} is ${a.type} but ${label(r.to)}.${b.name} is ${b.type}.`);
        }
      });
    }

    // Duplicate and redundant indexes
    const ixs = t.indexes.filter((ix) => !ix.partial && !ix.columns.includes('(expression)'));
    for (const a of ixs) {
      for (const b of ixs) {
        if (a === b || a.method !== b.method) continue;
        if (a.columns.length === b.columns.length && a.columns.every((c, i) => b.columns[i] === c)) {
          if (a.name < b.name) {
            // Keep the one that enforces the most (primary > unique > plain)
            const rank = (ix) => (ix.primary ? 2 : ix.unique ? 1 : 0);
            const drop = rank(a) < rank(b) ? a : b;
            add('warn', 'duplicate-index', t.id, `Duplicate index on ${name}(${a.columns.join(', ')})`,
              `${a.name} and ${b.name} cover the same columns; ${drop.name} can probably be dropped.`);
          }
        } else if (!a.unique && !a.primary && isPrefix(a.columns, b.columns) && a.columns.length < b.columns.length) {
          add('info', 'redundant-index', t.id, `Index ${a.name} may be redundant`,
            `Its columns (${a.columns.join(', ')}) are a prefix of ${b.name} (${b.columns.join(', ')}).`);
        }
      }
    }

    // Columns that look like references but have no foreign key
    const fkCols = new Set((outgoing.get(t.id) || []).flatMap((r) => r.fromColumns));
    for (const c of t.columns) {
      if (fkCols.has(c.name) || (t.primaryKey.length === 1 && t.primaryKey[0] === c.name)) continue;
      const m = /^(.+?)_?id$/i.exec(c.name);
      if (!m || c.name.toLowerCase() === 'id' || !/_id$|[a-z]Id$/.test(c.name)) continue;
      const stem = m[1].replace(/_$/, '').toLowerCase();
      const candidates = [stem, `${stem}s`, `${stem}es`, stem.replace(/y$/, 'ies')];
      const target = model.tables.find((x) => x.id !== t.id && x.kind === 'table' && candidates.includes(x.name.toLowerCase()) && x.primaryKey.length === 1);
      if (target) {
        add('info', 'possible-missing-fk', t.id, `${name}.${c.name} looks like a reference to ${label(target.id)}`,
          `There is no foreign key constraint, so the database will not stop orphaned rows.`);
      }
    }

    if (!(incoming.get(t.id) || []).length && !(outgoing.get(t.id) || []).length && model.relations.length) {
      add('info', 'isolated-table', t.id, `${name} has no relationships`, 'No foreign keys point to or from this table.');
    }
  }

  for (const r of model.relations) {
    if (r.external) {
      add('info', 'external-reference', r.from, `${label(r.from)} references ${r.to}, which is not loaded`,
        'Include that schema when connecting to draw this relationship.');
    }
  }

  const order = { error: 0, warn: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.rule.localeCompare(b.rule) || a.title.localeCompare(b.title));
  return findings;
}

export function summarize(model) {
  const tables = model.tables.filter((t) => t.kind === 'table');
  const views = model.tables.length - tables.length;
  const columns = model.tables.reduce((n, t) => n + t.columns.length, 0);
  const rows = tables.reduce((n, t) => n + (t.rowEstimate || 0), 0);
  const size = tables.reduce((n, t) => n + (t.sizeBytes || 0), 0);
  const indexes = tables.reduce((n, t) => n + t.indexes.length, 0);
  return { tables: tables.length, views, columns, relations: model.relations.length, indexes, rows, size };
}

export function formatBytes(n) {
  if (n == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

export function formatCount(n) {
  if (n == null) return '—';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(1)}k`;
  return n.toLocaleString();
}
