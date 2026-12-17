//! PostgreSQL introspection through pg_catalog. Every query runs inside a
//! READ ONLY transaction, so the app can never change the database it inspects.

use super::{
    clip, error_chain, like_pattern, order_clause, Check, Column, Conn, Index, Model, Relation, RowsPage, RowsQuery,
    SchemaInfo, SchemaList, Table, Unique,
};
use postgres_native_tls::MakeTlsConnector;
use std::collections::HashMap;
use std::time::Duration;
use tokio_postgres::config::SslMode;
use tokio_postgres::types::FromSql;
use tokio_postgres::{Client, Config, Row};

fn friendly(e: tokio_postgres::Error) -> String {
    if let Some(db) = e.as_db_error() {
        return match db.code().code() {
            "28P01" => "Password authentication failed for this user.".into(),
            _ => db.message().to_string(),
        };
    }
    let msg = error_chain(&e);
    if msg.contains("password missing") {
        return "This server needs a password for this user.".into();
    }
    if msg.contains("refused") {
        return "Connection refused. Is the database running and the port published?".into();
    }
    msg
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, col: &str) -> Result<T, String> {
    row.try_get(col).map_err(|e| format!("Unexpected value in column {col}: {}", error_chain(&e)))
}

async fn connect(conn: &Conn) -> Result<Client, String> {
    let mut cfg = match Conn::str(&conn.connection_string).filter(|_| conn.use_url.unwrap_or(false)) {
        Some(url) => url.parse::<Config>().map_err(|e| format!("Invalid connection URL: {}", error_chain(&e)))?,
        None => {
            let mut c = Config::new();
            c.host(Conn::str(&conn.host).unwrap_or("localhost"));
            c.port(Conn::str(&conn.port).and_then(|p| p.parse().ok()).unwrap_or(5432));
            if let Some(db) = Conn::str(&conn.database) { c.dbname(db); }
            if let Some(u) = Conn::str(&conn.user) { c.user(u); }
            if let Some(p) = conn.password.as_deref().filter(|p| !p.is_empty()) { c.password(p); }
            c.ssl_mode(SslMode::Disable);
            c
        }
    };
    cfg.application_name("dberd");
    cfg.connect_timeout(Duration::from_secs(10));
    cfg.options("-c statement_timeout=60000");

    let mut tls = native_tls::TlsConnector::builder();
    match conn.ssl_mode() {
        "require" => {
            cfg.ssl_mode(SslMode::Require);
            tls.danger_accept_invalid_certs(true).danger_accept_invalid_hostnames(true);
        }
        "verify" => { cfg.ssl_mode(SslMode::Require); }
        // "Off": keep whatever a URL asked for (sslmode=...), without verification
        _ => { tls.danger_accept_invalid_certs(true).danger_accept_invalid_hostnames(true); }
    }
    let connector = MakeTlsConnector::new(tls.build().map_err(|e| error_chain(&e))?);
    let (client, connection) = cfg.connect(connector).await.map_err(friendly)?;
    tauri::async_runtime::spawn(async move {
        let _ = connection.await;
    });
    Ok(client)
}

pub async fn list_schemas(conn: &Conn) -> Result<SchemaList, String> {
    let mut client = connect(conn).await?;
    let tx = client.build_transaction().read_only(true).start().await.map_err(friendly)?;
    let rows = tx
        .query(
            r"SELECT n.nspname::text AS name,
                     count(cl.oid) FILTER (WHERE cl.relkind IN ('r','p','v','m','f') AND NOT cl.relispartition)::bigint AS tables
              FROM pg_namespace n
              LEFT JOIN pg_class cl ON cl.relnamespace = n.oid
              WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
              GROUP BY n.nspname ORDER BY n.nspname",
            &[],
        )
        .await
        .map_err(friendly)?;
    let meta = tx.query_one("SELECT current_database()::text AS db, version() AS version", &[]).await.map_err(friendly)?;
    let mut schemas = vec![];
    for r in &rows {
        schemas.push(SchemaInfo { name: get(r, "name")?, tables: get(r, "tables")? });
    }
    let out = SchemaList { database: get(&meta, "db")?, version: get(&meta, "version")?, schemas };
    tx.commit().await.map_err(friendly)?;
    Ok(out)
}

fn action(code: &str) -> String {
    match code {
        "r" => "RESTRICT", "c" => "CASCADE", "n" => "SET NULL", "d" => "SET DEFAULT", _ => "NO ACTION",
    }
    .into()
}

pub async fn introspect(conn: &Conn, schemas: &[String]) -> Result<Model, String> {
    let mut client = connect(conn).await?;
    let tx = client.build_transaction().read_only(true).start().await.map_err(friendly)?;
    let meta = tx.query_one("SELECT current_database()::text AS db, version() AS version", &[]).await.map_err(friendly)?;
    let mut model = Model {
        dialect: "postgres".into(),
        database: get(&meta, "db")?,
        version: get(&meta, "version")?,
        schemas: schemas.to_vec(),
        tables: vec![],
        relations: vec![],
        loaded_at: 0,
    };

    let tables = tx
        .query(
            r"SELECT cl.oid AS oid, n.nspname::text AS schema, cl.relname::text AS name, cl.relkind::text AS kind,
                     obj_description(cl.oid, 'pg_class') AS comment,
                     CASE WHEN cl.reltuples < 0 THEN NULL ELSE cl.reltuples::bigint END AS row_estimate,
                     CASE WHEN cl.relkind IN ('r','p','m') THEN pg_total_relation_size(cl.oid) END AS size_bytes
              FROM pg_class cl
              JOIN pg_namespace n ON n.oid = cl.relnamespace
              WHERE n.nspname = ANY($1::text[]) AND cl.relkind IN ('r','p','v','m','f') AND NOT cl.relispartition
              ORDER BY n.nspname, cl.relname",
            &[&schemas],
        )
        .await
        .map_err(friendly)?;
    if tables.is_empty() {
        tx.commit().await.map_err(friendly)?;
        return Ok(model);
    }
    let mut by_oid: HashMap<u32, usize> = HashMap::new();
    let mut oids: Vec<u32> = vec![];
    for r in &tables {
        let kind: String = get(r, "kind")?;
        let kind = match kind.as_str() { "v" => "view", "m" => "materialized view", "f" => "foreign table", _ => "table" };
        let mut t = Table::new(&get::<String>(r, "schema")?, &get::<String>(r, "name")?, kind);
        t.comment = get::<Option<String>>(r, "comment")?.unwrap_or_default();
        t.row_estimate = get(r, "row_estimate")?;
        t.size_bytes = get(r, "size_bytes")?;
        let oid: u32 = get(r, "oid")?;
        by_oid.insert(oid, model.tables.len());
        oids.push(oid);
        model.tables.push(t);
    }

    let columns = tx
        .query(
            r"SELECT a.attrelid AS oid, a.attname::text AS name,
                     format_type(a.atttypid, a.atttypmod) AS type,
                     NOT a.attnotnull AS nullable,
                     pg_get_expr(d.adbin, d.adrelid) AS default_value,
                     a.attidentity::text AS identity, a.attgenerated::text AS generated,
                     col_description(a.attrelid, a.attnum) AS comment
              FROM pg_attribute a
              LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
              WHERE a.attrelid = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
              ORDER BY a.attrelid, a.attnum",
            &[&oids],
        )
        .await
        .map_err(friendly)?;
    for r in &columns {
        let Some(&ti) = by_oid.get(&get::<u32>(r, "oid")?) else { continue };
        let mut def: Option<String> = get(r, "default_value")?;
        let identity: String = get::<Option<String>>(r, "identity")?.unwrap_or_default();
        let generated: String = get::<Option<String>>(r, "generated")?.unwrap_or_default();
        if identity == "a" { def = Some("GENERATED ALWAYS AS IDENTITY".into()); }
        if identity == "d" { def = Some("GENERATED BY DEFAULT AS IDENTITY".into()); }
        if generated == "s" { def = Some(format!("GENERATED ALWAYS AS ({}) STORED", def.unwrap_or_default())); }
        model.tables[ti].columns.push(Column::new(
            get(r, "name")?,
            get(r, "type")?,
            get(r, "nullable")?,
            def,
            get::<Option<String>>(r, "comment")?.unwrap_or_default(),
        ));
    }

    let constraints = tx
        .query(
            r"SELECT con.conname::text AS name, con.contype::text AS type, con.conrelid AS oid,
                     array(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, o)
                           JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.o) AS columns,
                     fn.nspname::text AS ref_schema, fc.relname::text AS ref_table,
                     array(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, o)
                           JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.o) AS ref_columns,
                     con.confupdtype::text AS on_update, con.confdeltype::text AS on_delete,
                     CASE WHEN con.contype = 'c' THEN pg_get_constraintdef(con.oid) END AS definition
              FROM pg_constraint con
              LEFT JOIN pg_class fc ON fc.oid = con.confrelid
              LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
              WHERE con.conrelid = ANY($1) AND con.contype IN ('p','u','f','c')
              ORDER BY con.conname",
            &[&oids],
        )
        .await
        .map_err(friendly)?;
    for r in &constraints {
        let Some(&ti) = by_oid.get(&get::<u32>(r, "oid")?) else { continue };
        let name: String = get(r, "name")?;
        let cols: Vec<String> = get(r, "columns")?;
        match get::<String>(r, "type")?.as_str() {
            "p" => model.tables[ti].primary_key = cols,
            "u" => model.tables[ti].uniques.push(Unique { name, columns: cols }),
            "c" => model.tables[ti].checks.push(Check { name, definition: get::<Option<String>>(r, "definition")?.unwrap_or_default() }),
            "f" => {
                let to = format!("{}.{}", get::<String>(r, "ref_schema")?, get::<String>(r, "ref_table")?);
                let mut rel = Relation::new(
                    name,
                    model.tables[ti].id.clone(),
                    to,
                    action(&get::<String>(r, "on_update")?),
                    action(&get::<String>(r, "on_delete")?),
                );
                rel.from_columns = cols;
                rel.to_columns = get(r, "ref_columns")?;
                model.relations.push(rel);
            }
            _ => {}
        }
    }

    let indexes = tx
        .query(
            r"SELECT ix.indrelid AS oid, ic.relname::text AS name, ix.indisunique AS is_unique,
                     ix.indisprimary AS is_primary, am.amname::text AS method,
                     array(SELECT coalesce(a.attname::text, '(expression)') FROM unnest(ix.indkey) WITH ORDINALITY k(n, o)
                           LEFT JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.n
                           WHERE k.o <= ix.indnkeyatts ORDER BY k.o) AS columns,
                     ix.indpred IS NOT NULL AS partial,
                     pg_get_indexdef(ix.indexrelid) AS definition
              FROM pg_index ix
              JOIN pg_class ic ON ic.oid = ix.indexrelid
              JOIN pg_am am ON am.oid = ic.relam
              WHERE ix.indrelid = ANY($1)
              ORDER BY ic.relname",
            &[&oids],
        )
        .await
        .map_err(friendly)?;
    for r in &indexes {
        let Some(&ti) = by_oid.get(&get::<u32>(r, "oid")?) else { continue };
        model.tables[ti].indexes.push(Index {
            name: get(r, "name")?,
            columns: get(r, "columns")?,
            unique: get(r, "is_unique")?,
            primary: get(r, "is_primary")?,
            method: get(r, "method")?,
            partial: get(r, "partial")?,
            definition: get(r, "definition")?,
        });
    }
    tx.commit().await.map_err(friendly)?;
    Ok(model)
}

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// One page of rows. Every column is read as `::text`, which is Postgres' own
/// display form for any type (bytea as \x..., arrays, json, ranges...).
pub async fn rows(conn: &Conn, q: &RowsQuery) -> Result<RowsPage, String> {
    let mut client = connect(conn).await?;
    let tx = client.build_transaction().read_only(true).start().await.map_err(friendly)?;
    let from = format!("{}.{}", quote(&q.schema), quote(&q.table));
    let probe = tx.prepare(&format!("SELECT * FROM {from} LIMIT 0")).await.map_err(friendly)?;
    let columns: Vec<String> = probe.columns().iter().map(|c| c.name().to_string()).collect();
    if columns.is_empty() {
        return Ok(RowsPage { columns, rows: vec![], total: Some(0) });
    }

    let search = q.search.trim();
    let pattern = like_pattern(search);
    let (filter, params): (String, Vec<&(dyn tokio_postgres::types::ToSql + Sync)>) = if search.is_empty() {
        (String::new(), vec![])
    } else {
        let any: Vec<String> = columns.iter().map(|c| format!("{}::text ILIKE $1", quote(c))).collect();
        (format!(" WHERE {}", any.join(" OR ")), vec![&pattern])
    };

    let total = if q.count {
        let r = tx.query_one(&format!("SELECT count(*) FROM {from}{filter}"), &params).await.map_err(friendly)?;
        Some(get::<i64>(&r, "count")?.max(0) as u64)
    } else {
        None
    };
    let select: Vec<String> = columns.iter().map(|c| format!("{}::text", quote(c))).collect();
    let sql = format!(
        "SELECT {} FROM {from}{filter}{} LIMIT {} OFFSET {}",
        select.join(", "),
        order_clause(q, &columns, quote),
        q.limit,
        q.offset
    );
    let mut rows = vec![];
    for r in tx.query(&sql, &params).await.map_err(friendly)? {
        let mut out = Vec::with_capacity(columns.len());
        for i in 0..columns.len() {
            let v: Option<String> = r.try_get(i).map_err(|e| format!("Unexpected value: {}", error_chain(&e)))?;
            out.push(v.map(clip));
        }
        rows.push(out);
    }
    tx.commit().await.map_err(friendly)?;
    Ok(RowsPage { columns, rows, total })
}
