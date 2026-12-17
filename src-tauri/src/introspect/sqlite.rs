//! SQLite introspection. The file is opened read-only.

use super::{
    blob, clip, like_pattern, order_clause, Check, Column, Conn, Index, Model, Relation, RowsPage, RowsQuery, SchemaInfo,
    SchemaList, Table, Unique,
};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::collections::BTreeMap;
use std::path::Path;

fn err(e: rusqlite::Error) -> String {
    e.to_string()
}

fn open(conn: &Conn) -> Result<(Connection, String), String> {
    let file = Conn::str(&conn.file).ok_or("Choose a SQLite database file.")?;
    if !Path::new(file).is_file() {
        return Err(format!("SQLite file not found: {file}"));
    }
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(err)?;
    let name = Path::new(file).file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    Ok((db, name))
}

fn version(db: &Connection) -> Result<String, String> {
    let v: String = db.query_row("SELECT sqlite_version()", [], |r| r.get(0)).map_err(err)?;
    Ok(format!("SQLite {v}"))
}

const OBJECTS: &str = r"SELECT name, type, sql FROM sqlite_schema
    WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\_%' ESCAPE '\' ORDER BY name";

pub fn list_schemas(conn: &Conn) -> Result<SchemaList, String> {
    let (db, name) = open(conn)?;
    // Reading the schema also tells us early if the file is not a database
    let n: i64 = db
        .query_row(&format!("SELECT count(*) FROM ({OBJECTS})"), [], |r| r.get(0))
        .map_err(err)?;
    Ok(SchemaList { database: name, version: version(&db)?, schemas: vec![SchemaInfo { name: "main".into(), tables: n }] })
}

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Pulls CHECK (...) clauses out of a CREATE TABLE statement
fn checks_from_sql(sql: &str) -> Vec<Check> {
    let mut out = vec![];
    let upper = sql.to_ascii_uppercase(); // same byte offsets as sql
    let bytes = sql.as_bytes();
    let mut from = 0;
    while let Some(pos) = upper[from..].find("CHECK") {
        let start = from + pos;
        let mut i = start + 5;
        while i < bytes.len() && (bytes[i] as char).is_whitespace() { i += 1; }
        if i >= bytes.len() || bytes[i] != b'(' { from = start + 5; continue; }
        let mut depth = 0;
        while i < bytes.len() {
            match bytes[i] { b'(' => depth += 1, b')' => { depth -= 1; if depth == 0 { i += 1; break; } } _ => {} }
            i += 1;
        }
        out.push(Check { name: String::new(), definition: sql[start..i].to_string() });
        from = i;
    }
    out
}

pub fn introspect(conn: &Conn) -> Result<Model, String> {
    let (db, name) = open(conn)?;
    let mut model = Model {
        dialect: "sqlite".into(),
        database: name,
        version: version(&db)?,
        schemas: vec!["main".into()],
        tables: vec![],
        relations: vec![],
        loaded_at: 0,
    };
    let objects: Vec<(String, String, Option<String>)> = {
        let mut st = db.prepare(OBJECTS).map_err(err)?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)?
    };

    for (oname, otype, sql) in objects {
        let is_table = otype == "table";
        let mut t = Table::new("main", &oname, if is_table { "table" } else { "view" });

        // (name, type, notnull, default, pk position, hidden)
        let cols: Vec<(String, String, bool, Option<String>, i64, i64)> = {
            let mut st = db.prepare("SELECT name, type, \"notnull\", dflt_value, pk, hidden FROM pragma_table_xinfo(?1)").map_err(err)?;
            let rows = st
                .query_map([&oname], |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default(), r.get::<_, i64>(2)? != 0, r.get(3)?, r.get(4)?, r.get(5)?)))
                .map_err(err)?;
            rows.collect::<Result<_, _>>().map_err(err)?
        };
        let pk_count = cols.iter().filter(|c| c.4 > 0).count();
        let mut pk: Vec<(i64, String)> = vec![];
        for (cname, ctype, notnull, dflt, pkpos, hidden) in cols {
            if hidden == 1 { continue; } // virtual-table hidden columns
            let def = if hidden == 2 || hidden == 3 { Some("GENERATED".into()) } else { dflt };
            // A rowid alias (INTEGER PRIMARY KEY) can never be NULL even if not declared NOT NULL
            let rowid_alias = pkpos == 1 && pk_count == 1 && ctype.eq_ignore_ascii_case("integer");
            let ctype = if ctype.is_empty() { "ANY".to_string() } else { ctype };
            if pkpos > 0 { pk.push((pkpos, cname.clone())); }
            t.columns.push(Column::new(cname, ctype, !notnull && !rowid_alias, def, String::new()));
        }
        pk.sort();
        t.primary_key = pk.into_iter().map(|p| p.1).collect();

        if is_table {
            // (name, unique, origin, partial)
            let list: Vec<(String, bool, String, bool)> = {
                let mut st = db.prepare("SELECT name, \"unique\", origin, partial FROM pragma_index_list(?1)").map_err(err)?;
                let rows = st.query_map([&oname], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?, r.get::<_, i64>(3)? != 0))).map_err(err)?;
                rows.collect::<Result<_, _>>().map_err(err)?
            };
            for (iname, unique, origin, partial) in list {
                let icols: Vec<String> = {
                    let mut st = db.prepare("SELECT name FROM pragma_index_info(?1) ORDER BY seqno").map_err(err)?;
                    let rows = st.query_map([&iname], |r| Ok(r.get::<_, Option<String>>(0)?.unwrap_or_else(|| "(expression)".into()))).map_err(err)?;
                    rows.collect::<Result<_, _>>().map_err(err)?
                };
                let isql: Option<String> = db
                    .query_row("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?1", [&iname], |r| r.get(0))
                    .optional()
                    .map_err(err)?
                    .flatten();
                let definition = isql.unwrap_or_else(|| {
                    format!(
                        "{}INDEX {} ({}) -- implicit ({})",
                        if unique { "UNIQUE " } else { "" },
                        iname,
                        icols.join(", "),
                        if origin == "pk" { "primary key" } else { "unique constraint" }
                    )
                });
                if origin == "u" {
                    t.uniques.push(Unique { name: iname.clone(), columns: icols.clone() });
                }
                t.indexes.push(Index { name: iname, columns: icols, unique, primary: origin == "pk", method: "btree".into(), partial, definition });
            }

            // (id, parent table, from, to, on_update, on_delete)
            let fk_rows: Vec<(i64, String, String, Option<String>, String, String)> = {
                let mut st = db
                    .prepare("SELECT id, \"table\", \"from\", \"to\", on_update, on_delete FROM pragma_foreign_key_list(?1) ORDER BY id, seq")
                    .map_err(err)?;
                let rows = st.query_map([&oname], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))).map_err(err)?;
                rows.collect::<Result<_, _>>().map_err(err)?
            };
            let mut groups: BTreeMap<i64, (Relation, String, bool)> = BTreeMap::new();
            for (id, parent, from, to, on_update, on_delete) in fk_rows {
                let g = groups.entry(id).or_insert_with(|| {
                    (Relation::new(format!("fk_{oname}_{id}"), t.id.clone(), format!("main.{parent}"), on_update, on_delete), parent.clone(), false)
                });
                g.0.from_columns.push(from);
                match to {
                    Some(c) => g.0.to_columns.push(c),
                    None => g.2 = true,
                }
            }
            for (_, (mut rel, parent, implicit)) in groups {
                // "REFERENCES parent" without columns means the parent's primary key
                if implicit {
                    let mut st = db.prepare("SELECT name FROM pragma_table_info(?1) WHERE pk > 0 ORDER BY pk").map_err(err)?;
                    let pk: Vec<String> = st.query_map([&parent], |r| r.get(0)).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
                    rel.to_columns = if pk.is_empty() { rel.from_columns.iter().map(|_| "rowid".to_string()).collect() } else { pk };
                }
                model.relations.push(rel);
            }
            if let Some(sql) = &sql {
                t.checks = checks_from_sql(sql);
            }
            // Exact count; fails harmlessly for virtual tables whose module is missing
            t.row_estimate = db.query_row(&format!("SELECT count(*) FROM {}", quote(&oname)), [], |r| r.get(0)).ok();
        }
        model.tables.push(t);
    }
    Ok(model)
}

/// One page of rows from the read-only file
pub fn rows(conn: &Conn, q: &RowsQuery) -> Result<RowsPage, String> {
    let (db, _) = open(conn)?;
    let from = format!("{}.{}", quote(&q.schema), quote(&q.table));
    let columns: Vec<String> = db
        .prepare(&format!("SELECT * FROM {from} LIMIT 0"))
        .map_err(err)?
        .column_names()
        .into_iter()
        .map(String::from)
        .collect();

    let search = q.search.trim();
    let (filter, params) = if search.is_empty() {
        (String::new(), vec![])
    } else {
        let any: Vec<String> = columns.iter().map(|c| format!(r"CAST({} AS TEXT) LIKE ?1 ESCAPE '\'", quote(c))).collect();
        (format!(" WHERE {}", any.join(" OR ")), vec![like_pattern(search)])
    };

    let total = if q.count {
        let n: i64 = db
            .query_row(&format!("SELECT count(*) FROM {from}{filter}"), rusqlite::params_from_iter(&params), |r| r.get(0))
            .map_err(err)?;
        Some(n.max(0) as u64)
    } else {
        None
    };
    let sql = format!("SELECT * FROM {from}{filter}{} LIMIT {} OFFSET {}", order_clause(q, &columns, quote), q.limit, q.offset);
    let mut stmt = db.prepare(&sql).map_err(err)?;
    let mut found = stmt.query(rusqlite::params_from_iter(&params)).map_err(err)?;
    let mut rows = vec![];
    while let Some(r) = found.next().map_err(err)? {
        let mut out = Vec::with_capacity(columns.len());
        for i in 0..columns.len() {
            out.push(match r.get_ref(i).map_err(err)? {
                ValueRef::Null => None,
                ValueRef::Integer(n) => Some(n.to_string()),
                ValueRef::Real(f) => Some(f.to_string()),
                ValueRef::Text(t) => Some(clip(String::from_utf8_lossy(t).into_owned())),
                ValueRef::Blob(b) => Some(blob(b)),
            });
        }
        rows.push(out);
    }
    Ok(RowsPage { columns, rows, total })
}
