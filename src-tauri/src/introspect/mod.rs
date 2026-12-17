//! Schema model shared by all database drivers, plus the derived facts the
//! diagram needs (key flags per column, relationship cardinality).

pub mod mysql;
pub mod postgres;
pub mod sqlite;

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Connection settings sent by the window. Secrets may be absent when they
/// are stored in the OS credential store under `id`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Conn {
    pub id: Option<String>,
    pub dialect: String,
    pub name: Option<String>,
    pub host: Option<String>,
    pub port: Option<String>,
    pub database: Option<String>,
    pub user: Option<String>,
    pub password: Option<String>,
    pub ssl: Option<String>,
    pub file: Option<String>,
    pub use_url: Option<bool>,
    pub connection_string: Option<String>,
    pub last_schemas: Option<Vec<String>>,
}

impl Conn {
    pub fn str(v: &Option<String>) -> Option<&str> {
        v.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }
    pub fn ssl_mode(&self) -> &str {
        Conn::str(&self.ssl).unwrap_or("disable")
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaInfo {
    pub name: String,
    pub tables: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaList {
    pub database: String,
    pub version: String,
    pub schemas: Vec<SchemaInfo>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub data_type: String,
    pub nullable: bool,
    pub default: Option<String>,
    pub comment: String,
    pub pk: bool,
    pub unique: bool,
    pub fk: bool,
}

impl Column {
    pub fn new(name: String, data_type: String, nullable: bool, default: Option<String>, comment: String) -> Self {
        Column { name, data_type, nullable, default, comment, pk: false, unique: false, fk: false }
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct Unique {
    pub name: String,
    pub columns: Vec<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct Check {
    pub name: String,
    pub definition: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct Index {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
    pub method: String,
    pub partial: bool,
    pub definition: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Table {
    pub id: String,
    pub schema: String,
    pub name: String,
    pub kind: String,
    pub comment: String,
    pub row_estimate: Option<i64>,
    pub size_bytes: Option<i64>,
    pub columns: Vec<Column>,
    pub primary_key: Vec<String>,
    pub uniques: Vec<Unique>,
    pub checks: Vec<Check>,
    pub indexes: Vec<Index>,
}

impl Table {
    pub fn new(schema: &str, name: &str, kind: &str) -> Self {
        Table {
            id: format!("{schema}.{name}"),
            schema: schema.to_string(),
            name: name.to_string(),
            kind: kind.to_string(),
            comment: String::new(),
            row_estimate: None,
            size_bytes: None,
            columns: vec![],
            primary_key: vec![],
            uniques: vec![],
            checks: vec![],
            indexes: vec![],
        }
    }
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Relation {
    pub name: String,
    pub from: String,
    pub from_columns: Vec<String>,
    pub to: String,
    pub to_columns: Vec<String>,
    pub on_update: String,
    pub on_delete: String,
    /// How many child rows per parent row: "one" or "many"
    pub child_cardinality: String,
    /// A child row may exist without a parent (nullable FK)
    pub parent_optional: bool,
    /// The parent table is in a schema that was not loaded
    pub external: bool,
}

impl Relation {
    pub fn new(name: String, from: String, to: String, on_update: String, on_delete: String) -> Self {
        Relation {
            name, from, from_columns: vec![], to, to_columns: vec![], on_update, on_delete,
            child_cardinality: "many".into(), parent_optional: false, external: false,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub dialect: String,
    pub database: String,
    pub version: String,
    pub schemas: Vec<String>,
    pub tables: Vec<Table>,
    pub relations: Vec<Relation>,
    /// Milliseconds since the Unix epoch
    pub loaded_at: u64,
}

fn same_set(a: &[String], b: &[String]) -> bool {
    a.len() == b.len() && a.iter().all(|x| b.contains(x))
}

pub fn normalize(mut model: Model) -> Model {
    for t in &mut model.tables {
        // Unique indexes enforce uniqueness just like unique constraints
        let extra: Vec<Unique> = t
            .indexes
            .iter()
            .filter(|ix| ix.unique && !ix.primary && !ix.partial && !ix.columns.iter().any(|c| c == "(expression)"))
            .filter(|ix| !t.uniques.iter().any(|u| same_set(&u.columns, &ix.columns)))
            .map(|ix| Unique { name: ix.name.clone(), columns: ix.columns.clone() })
            .collect();
        for u in extra {
            if !t.uniques.iter().any(|x| same_set(&x.columns, &u.columns)) {
                t.uniques.push(u);
            }
        }
        let pk = t.primary_key.clone();
        let uniques = t.uniques.clone();
        for c in &mut t.columns {
            c.pk = pk.contains(&c.name);
            c.unique = uniques.iter().any(|u| u.columns.len() == 1 && u.columns[0] == c.name);
            c.fk = false;
        }
    }
    let index: HashMap<String, usize> = model.tables.iter().enumerate().map(|(i, t)| (t.id.clone(), i)).collect();
    for r in &mut model.relations {
        r.external = !index.contains_key(&r.to);
        let Some(&ci) = index.get(&r.from) else { continue };
        let child = &mut model.tables[ci];
        let fk_cols: HashSet<&String> = r.from_columns.iter().collect();
        for c in &mut child.columns {
            if fk_cols.contains(&c.name) {
                c.fk = true;
            }
        }
        let child_unique = same_set(&child.primary_key, &r.from_columns)
            || child.uniques.iter().any(|u| same_set(&u.columns, &r.from_columns));
        r.child_cardinality = if child_unique { "one" } else { "many" }.into();
        r.parent_optional = r.from_columns.iter().any(|n| child.columns.iter().find(|c| &c.name == n).map_or(true, |c| c.nullable));
    }
    model
}

pub async fn list_schemas(conn: &Conn) -> Result<SchemaList, String> {
    match conn.dialect.as_str() {
        "postgres" => postgres::list_schemas(conn).await,
        "mysql" => mysql::list_schemas(conn).await,
        "sqlite" => {
            let c = conn.clone();
            tauri::async_runtime::spawn_blocking(move || sqlite::list_schemas(&c)).await.map_err(|e| e.to_string())?
        }
        other => Err(format!("Unsupported database type: {other}")),
    }
}

pub async fn introspect(conn: &Conn, schemas: Vec<String>) -> Result<Model, String> {
    let mut model = match conn.dialect.as_str() {
        "postgres" => postgres::introspect(conn, &schemas).await?,
        "mysql" => mysql::introspect(conn, &schemas).await?,
        "sqlite" => {
            let c = conn.clone();
            tauri::async_runtime::spawn_blocking(move || sqlite::introspect(&c)).await.map_err(|e| e.to_string())??
        }
        other => return Err(format!("Unsupported database type: {other}")),
    };
    model.loaded_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(normalize(model))
}

// ---------- browsing rows ----------

/// One page of a table's rows, asked for by the data viewer.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowsQuery {
    pub schema: String,
    pub table: String,
    /// Text to find in any column (case-insensitive substring)
    #[serde(default)]
    pub search: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default = "default_limit")]
    pub limit: u64,
    /// Columns to sort by, normally the primary key, so pages are stable
    #[serde(default)]
    pub order_by: Vec<String>,
    /// Also count the matching rows (skipped when only the page changes)
    #[serde(default = "default_true")]
    pub count: bool,
}

fn default_limit() -> u64 { 50 }
fn default_true() -> bool { true }
pub const MAX_PAGE: u64 = 500;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowsPage {
    pub columns: Vec<String>,
    /// Every value as display text; None is SQL NULL
    pub rows: Vec<Vec<Option<String>>>,
    pub total: Option<u64>,
}

/// Longest value sent to the window, in characters
const MAX_CELL: usize = 2000;

pub fn clip(mut s: String) -> String {
    if let Some((i, _)) = s.char_indices().nth(MAX_CELL) {
        s.truncate(i);
        s.push('…');
    }
    s
}

/// Binary values are shown as the start of their hex form, like Postgres' bytea
pub fn blob(b: &[u8]) -> String {
    let hex: String = b.iter().take(32).map(|x| format!("{x:02x}")).collect();
    if b.len() > 32 { format!("\\x{hex}… ({} bytes)", b.len()) } else { format!("\\x{hex}") }
}

/// `%text%` for LIKE, with the wildcards in the text escaped by a backslash
pub fn like_pattern(text: &str) -> String {
    let mut p = String::from("%");
    for ch in text.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            p.push('\\');
        }
        p.push(ch);
    }
    p.push('%');
    p
}

/// ORDER BY for the requested columns that really exist in the result.
/// Identifiers come from the database's own column list and are quoted.
pub fn order_clause(q: &RowsQuery, columns: &[String], quote: fn(&str) -> String) -> String {
    let cols: Vec<String> = q.order_by.iter().filter(|c| columns.contains(c)).map(|c| quote(c)).collect();
    if cols.is_empty() { String::new() } else { format!(" ORDER BY {}", cols.join(", ")) }
}

pub async fn rows(conn: &Conn, mut q: RowsQuery) -> Result<RowsPage, String> {
    q.limit = q.limit.clamp(1, MAX_PAGE);
    match conn.dialect.as_str() {
        "postgres" => postgres::rows(conn, &q).await,
        "mysql" => mysql::rows(conn, &q).await,
        "sqlite" => {
            let c = conn.clone();
            tauri::async_runtime::spawn_blocking(move || sqlite::rows(&c, &q)).await.map_err(|e| e.to_string())?
        }
        other => Err(format!("Unsupported database type: {other}")),
    }
}

/// Full error text including the underlying causes, which drivers often hide.
pub fn error_chain(e: &(dyn std::error::Error + 'static)) -> String {
    let mut parts = vec![e.to_string()];
    let mut src = e.source();
    while let Some(s) = src {
        let t = s.to_string();
        if !parts.iter().any(|p| p.contains(&t)) {
            parts.push(t);
        }
        src = s.source();
    }
    parts.join(": ")
}
