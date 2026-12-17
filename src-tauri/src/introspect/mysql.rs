//! MySQL / MariaDB introspection through information_schema.
//! In MySQL a "schema" is a database, so the schema picker lists databases.
//! Every value is read as text (CAST ... AS CHAR) so server and version
//! differences in information_schema column types don't matter.

use super::{
    blob, clip, error_chain, like_pattern, order_clause, Check, Column, Conn, Index, Model, Relation, RowsPage,
    RowsQuery, SchemaInfo, SchemaList, Table, Unique,
};
use mysql_async::consts::ColumnType;
use mysql_async::prelude::*;
use mysql_async::{Opts, OptsBuilder, Params, Row, SslOpts, Value};
use std::collections::HashMap;
use std::time::Duration;

const SYSTEM_SCHEMAS: [&str; 4] = ["mysql", "information_schema", "performance_schema", "sys"];

fn friendly(e: mysql_async::Error) -> String {
    let msg = error_chain(&e);
    if msg.contains("refused") {
        return "Connection refused. Is the database running and the port published?".into();
    }
    msg
}

async fn connect(conn: &Conn) -> Result<mysql_async::Conn, String> {
    let ssl = match conn.ssl_mode() {
        "require" => Some(SslOpts::default().with_danger_accept_invalid_certs(true).with_danger_skip_domain_validation(true)),
        "verify" => Some(SslOpts::default()),
        _ => None,
    };
    let builder = match Conn::str(&conn.connection_string).filter(|_| conn.use_url.unwrap_or(false)) {
        Some(url) => OptsBuilder::from_opts(Opts::from_url(url).map_err(|e| format!("Invalid connection URL: {e}"))?),
        None => OptsBuilder::default()
            .ip_or_hostname(Conn::str(&conn.host).unwrap_or("localhost"))
            .tcp_port(Conn::str(&conn.port).and_then(|p| p.parse().ok()).unwrap_or(3306))
            .user(Conn::str(&conn.user))
            .pass(conn.password.as_deref().filter(|p| !p.is_empty()))
            .db_name(Conn::str(&conn.database)),
    };
    let builder = if ssl.is_some() { builder.ssl_opts(ssl) } else { builder };
    let fut = mysql_async::Conn::new(builder);
    match tokio::time::timeout(Duration::from_secs(10), fut).await {
        Ok(r) => r.map_err(friendly),
        Err(_) => Err("Timed out connecting to the server.".into()),
    }
}

fn text(row: &Row, i: usize) -> Option<String> {
    match row.as_ref(i)? {
        Value::NULL => None,
        Value::Bytes(b) => Some(String::from_utf8_lossy(b).into_owned()),
        Value::Int(n) => Some(n.to_string()),
        Value::UInt(n) => Some(n.to_string()),
        Value::Float(n) => Some(n.to_string()),
        Value::Double(n) => Some(n.to_string()),
        other => Some(other.as_sql(true)),
    }
}
fn s(row: &Row, i: usize) -> String { text(row, i).unwrap_or_default() }
fn n(row: &Row, i: usize) -> Option<i64> { text(row, i).and_then(|v| v.parse::<f64>().ok()).map(|v| v as i64) }

fn placeholders(n: usize) -> String { vec!["?"; n].join(",") }
fn params(list: &[String]) -> Params { Params::Positional(list.iter().map(|s| Value::from(s.as_str())).collect()) }

pub async fn list_schemas(conn: &Conn) -> Result<SchemaList, String> {
    let mut c = connect(conn).await?;
    c.query_drop("START TRANSACTION READ ONLY").await.map_err(friendly)?;
    let sys: Vec<String> = SYSTEM_SCHEMAS.iter().map(|s| s.to_string()).collect();
    let rows: Vec<Row> = c
        .exec(
            format!(
                "SELECT CAST(s.SCHEMA_NAME AS CHAR), CAST(COUNT(t.TABLE_NAME) AS CHAR)
                 FROM information_schema.SCHEMATA s
                 LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME
                 WHERE s.SCHEMA_NAME NOT IN ({}) GROUP BY s.SCHEMA_NAME ORDER BY s.SCHEMA_NAME",
                placeholders(sys.len())
            ),
            params(&sys),
        )
        .await
        .map_err(friendly)?;
    let meta: Vec<Row> = c.query("SELECT CAST(DATABASE() AS CHAR), CAST(VERSION() AS CHAR)").await.map_err(friendly)?;
    c.query_drop("COMMIT").await.map_err(friendly)?;
    let _ = c.disconnect().await;
    let m = meta.first().ok_or("No reply from server")?;
    Ok(SchemaList {
        database: text(m, 0).or_else(|| conn.database.clone()).unwrap_or_default(),
        version: s(m, 1),
        schemas: rows.iter().map(|r| SchemaInfo { name: s(r, 0), tables: n(r, 1).unwrap_or(0) }).collect(),
    })
}

pub async fn introspect(conn: &Conn, schemas: &[String]) -> Result<Model, String> {
    let mut c = connect(conn).await?;
    c.query_drop("START TRANSACTION READ ONLY").await.map_err(friendly)?;
    let meta: Vec<Row> = c.query("SELECT CAST(DATABASE() AS CHAR), CAST(VERSION() AS CHAR)").await.map_err(friendly)?;
    let m = meta.first().ok_or("No reply from server")?;
    let mut model = Model {
        dialect: "mysql".into(),
        database: text(m, 0).or_else(|| Conn::str(&conn.database).map(String::from)).unwrap_or_else(|| schemas.join(", ")),
        version: s(m, 1),
        schemas: schemas.to_vec(),
        tables: vec![],
        relations: vec![],
        loaded_at: 0,
    };
    if schemas.is_empty() {
        return Ok(model);
    }
    let ph = placeholders(schemas.len());

    let tables: Vec<Row> = c
        .exec(
            format!(
                "SELECT CAST(TABLE_SCHEMA AS CHAR), CAST(TABLE_NAME AS CHAR), CAST(TABLE_TYPE AS CHAR), CAST(TABLE_COMMENT AS CHAR),
                        CAST(TABLE_ROWS AS CHAR), CAST(DATA_LENGTH + INDEX_LENGTH AS CHAR)
                 FROM information_schema.TABLES WHERE TABLE_SCHEMA IN ({ph}) ORDER BY TABLE_SCHEMA, TABLE_NAME"
            ),
            params(schemas),
        )
        .await
        .map_err(friendly)?;
    let columns: Vec<Row> = c
        .exec(
            format!(
                "SELECT CAST(TABLE_SCHEMA AS CHAR), CAST(TABLE_NAME AS CHAR), CAST(COLUMN_NAME AS CHAR), CAST(COLUMN_TYPE AS CHAR),
                        CAST(IS_NULLABLE AS CHAR), CAST(COLUMN_DEFAULT AS CHAR), CAST(EXTRA AS CHAR), CAST(COLUMN_COMMENT AS CHAR),
                        CAST(GENERATION_EXPRESSION AS CHAR)
                 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA IN ({ph})
                 ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION"
            ),
            params(schemas),
        )
        .await
        .map_err(friendly)?;
    let stats: Vec<Row> = c
        .exec(
            format!(
                "SELECT CAST(TABLE_SCHEMA AS CHAR), CAST(TABLE_NAME AS CHAR), CAST(INDEX_NAME AS CHAR), CAST(NON_UNIQUE AS CHAR),
                        CAST(COLUMN_NAME AS CHAR), CAST(INDEX_TYPE AS CHAR), CAST(SUB_PART AS CHAR)
                 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA IN ({ph})
                 ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX"
            ),
            params(schemas),
        )
        .await
        .map_err(friendly)?;
    let fks: Vec<Row> = c
        .exec(
            format!(
                "SELECT CAST(k.CONSTRAINT_SCHEMA AS CHAR), CAST(k.TABLE_NAME AS CHAR), CAST(k.CONSTRAINT_NAME AS CHAR), CAST(k.COLUMN_NAME AS CHAR),
                        CAST(k.REFERENCED_TABLE_SCHEMA AS CHAR), CAST(k.REFERENCED_TABLE_NAME AS CHAR), CAST(k.REFERENCED_COLUMN_NAME AS CHAR),
                        CAST(r.UPDATE_RULE AS CHAR), CAST(r.DELETE_RULE AS CHAR)
                 FROM information_schema.KEY_COLUMN_USAGE k
                 JOIN information_schema.REFERENTIAL_CONSTRAINTS r
                   ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
                 WHERE k.CONSTRAINT_SCHEMA IN ({ph}) AND k.REFERENCED_TABLE_NAME IS NOT NULL
                 ORDER BY k.CONSTRAINT_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION"
            ),
            params(schemas),
        )
        .await
        .map_err(friendly)?;
    // CHECK_CONSTRAINTS does not exist before MySQL 8.0.16 / MariaDB 10.2
    let checks: Vec<Row> = c
        .exec(
            format!(
                "SELECT CAST(tc.TABLE_SCHEMA AS CHAR), CAST(tc.TABLE_NAME AS CHAR), CAST(cc.CONSTRAINT_NAME AS CHAR), CAST(cc.CHECK_CLAUSE AS CHAR)
                 FROM information_schema.TABLE_CONSTRAINTS tc
                 JOIN information_schema.CHECK_CONSTRAINTS cc
                   ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
                 WHERE tc.TABLE_SCHEMA IN ({ph}) AND tc.CONSTRAINT_TYPE = 'CHECK'"
            ),
            params(schemas),
        )
        .await
        .unwrap_or_default();
    c.query_drop("COMMIT").await.map_err(friendly)?;
    let _ = c.disconnect().await;

    let key = |sch: &str, t: &str| format!("{sch}.{t}");
    let mut by_id: HashMap<String, usize> = HashMap::new();
    for r in &tables {
        let kind = if s(r, 2).contains("VIEW") { "view" } else { "table" };
        let mut t = Table::new(&s(r, 0), &s(r, 1), kind);
        t.comment = s(r, 3);
        t.row_estimate = n(r, 4);
        t.size_bytes = n(r, 5);
        by_id.insert(t.id.clone(), model.tables.len());
        model.tables.push(t);
    }
    for r in &columns {
        let Some(&ti) = by_id.get(&key(&s(r, 0), &s(r, 1))) else { continue };
        let mut def = text(r, 5);
        let generated = s(r, 8);
        if !generated.is_empty() {
            def = Some(format!("GENERATED AS ({generated})"));
        } else if s(r, 6).to_lowercase().contains("auto_increment") {
            def = Some("AUTO_INCREMENT".into());
        }
        model.tables[ti].columns.push(Column::new(s(r, 2), s(r, 3), s(r, 4) == "YES", def, s(r, 7)));
    }
    let mut idx: HashMap<(usize, String), usize> = HashMap::new();
    for r in &stats {
        let Some(&ti) = by_id.get(&key(&s(r, 0), &s(r, 1))) else { continue };
        let name = s(r, 2);
        let t = &mut model.tables[ti];
        let ii = *idx.entry((ti, name.clone())).or_insert_with(|| {
            t.indexes.push(Index {
                primary: name == "PRIMARY",
                name: name.clone(),
                columns: vec![],
                unique: s(r, 3) == "0",
                method: s(r, 5).to_lowercase(),
                partial: false,
                definition: String::new(),
            });
            t.indexes.len() - 1
        });
        let ix = &mut t.indexes[ii];
        ix.columns.push(text(r, 4).unwrap_or_else(|| "(expression)".into()));
        if text(r, 6).is_some() {
            ix.partial = true; // prefix index on part of a column
        }
    }
    for t in &mut model.tables {
        for ix in &mut t.indexes {
            ix.definition = format!(
                "{}INDEX {} USING {} ({})",
                if ix.unique { "UNIQUE " } else { "" },
                ix.name,
                ix.method.to_uppercase(),
                ix.columns.join(", ")
            );
            if ix.primary {
                t.primary_key = ix.columns.clone();
            } else if ix.unique {
                t.uniques.push(Unique { name: ix.name.clone(), columns: ix.columns.clone() });
            }
        }
    }
    let mut rels: HashMap<String, usize> = HashMap::new();
    for r in &fks {
        let from = key(&s(r, 0), &s(r, 1));
        let k = format!("{from}|{}", s(r, 2));
        let ri = *rels.entry(k).or_insert_with(|| {
            model.relations.push(Relation::new(s(r, 2), from.clone(), key(&s(r, 4), &s(r, 5)), s(r, 7), s(r, 8)));
            model.relations.len() - 1
        });
        model.relations[ri].from_columns.push(s(r, 3));
        model.relations[ri].to_columns.push(s(r, 6));
    }
    for r in &checks {
        if let Some(&ti) = by_id.get(&key(&s(r, 0), &s(r, 1))) {
            model.tables[ti].checks.push(Check { name: s(r, 2), definition: format!("CHECK {}", s(r, 3)) });
        }
    }
    Ok(model)
}

fn quote(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

/// Display text for a value read with the binary protocol. The column type
/// tells a DATE from a DATETIME at midnight, and marks BIT values (sent as
/// raw bytes) so they show as numbers.
fn cell(v: &Value, ty: ColumnType) -> Option<String> {
    Some(match v {
        Value::NULL => return None,
        Value::Bytes(b) if ty == ColumnType::MYSQL_TYPE_BIT && b.len() <= 8 => {
            b.iter().fold(0u64, |n, x| (n << 8) | u64::from(*x)).to_string()
        }
        Value::Bytes(b) => match std::str::from_utf8(b) {
            Ok(s) => clip(s.to_string()),
            Err(_) => blob(b),
        },
        Value::Int(n) => n.to_string(),
        Value::UInt(n) => n.to_string(),
        Value::Float(n) => n.to_string(),
        Value::Double(n) => n.to_string(),
        Value::Date(y, mo, d, h, mi, s, us) => {
            let date = format!("{y:04}-{mo:02}-{d:02}");
            match (h, mi, s, us) {
                _ if ty == ColumnType::MYSQL_TYPE_DATE => date,
                (_, _, _, 0) => format!("{date} {h:02}:{mi:02}:{s:02}"),
                _ => format!("{date} {h:02}:{mi:02}:{s:02}.{us:06}"),
            }
        }
        Value::Time(neg, d, h, mi, s, us) => {
            let sign = if *neg { "-" } else { "" };
            let hours = d * 24 + u32::from(*h);
            let frac = if *us > 0 { format!(".{us:06}") } else { String::new() };
            format!("{sign}{hours:02}:{mi:02}:{s:02}{frac}")
        }
    })
}

/// One page of rows. The search casts every column to text in the
/// connection's collation, which is case-insensitive by default.
pub async fn rows(conn: &Conn, q: &RowsQuery) -> Result<RowsPage, String> {
    let mut c = connect(conn).await?;
    c.query_drop("START TRANSACTION READ ONLY").await.map_err(friendly)?;
    let from = format!("{}.{}", quote(&q.schema), quote(&q.table));
    let probe = c.prep(format!("SELECT * FROM {from} LIMIT 0")).await.map_err(friendly)?;
    let columns: Vec<String> = probe.columns().iter().map(|col| col.name_str().into_owned()).collect();
    let types: Vec<ColumnType> = probe.columns().iter().map(|col| col.column_type()).collect();
    c.close(probe).await.map_err(friendly)?;

    let search = q.search.trim();
    let (filter, params) = if search.is_empty() {
        (String::new(), Params::Empty)
    } else {
        let any: Vec<String> = columns.iter().map(|col| format!("CAST({} AS CHAR) LIKE ?", quote(col))).collect();
        let pattern = Value::from(like_pattern(search));
        (format!(" WHERE {}", any.join(" OR ")), Params::Positional(vec![pattern; columns.len()]))
    };

    let total = if q.count {
        let r: Option<Row> = c.exec_first(format!("SELECT COUNT(*) FROM {from}{filter}"), params.clone()).await.map_err(friendly)?;
        Some(r.as_ref().and_then(|r| n(r, 0)).unwrap_or(0).max(0) as u64)
    } else {
        None
    };
    let sql = format!("SELECT * FROM {from}{filter}{} LIMIT {} OFFSET {}", order_clause(q, &columns, quote), q.limit, q.offset);
    let found: Vec<Row> = c.exec(sql, params).await.map_err(friendly)?;
    let rows = found.iter().map(|r| (0..columns.len()).map(|i| r.as_ref(i).and_then(|v| cell(v, types[i]))).collect()).collect();
    c.query_drop("COMMIT").await.map_err(friendly)?;
    let _ = c.disconnect().await;
    Ok(RowsPage { columns, rows, total })
}
