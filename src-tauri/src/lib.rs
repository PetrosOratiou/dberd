mod introspect;

use introspect::{Conn, Model, SchemaList};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const KEYRING_SERVICE: &str = "SchemaLens";

// ---------- small JSON store in the app-data folder ----------

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn read_json<T: for<'de> Deserialize<'de>>(file: &Path) -> Option<T> {
    fs::read_to_string(file).ok().and_then(|s| serde_json::from_str(&s).ok())
}

fn write_json<T: Serialize>(file: &Path, value: &T) -> Result<(), String> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = file.with_extension("tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, file).map_err(|e| e.to_string())
}

/// A saved connection. Passwords and connection URLs are never written here:
/// they go to the OS credential store (Windows Credential Manager, macOS
/// Keychain, Secret Service on Linux), and only when the user asks.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SavedConn {
    id: String,
    name: String,
    dialect: String,
    host: String,
    port: String,
    database: String,
    user: String,
    ssl: String,
    file: String,
    use_url: bool,
    last_schemas: Vec<String>,
    last_used: u64,
    has_secret: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Secret {
    password: Option<String>,
    connection_string: Option<String>,
}

fn connections_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("connections.json"))
}

fn load_connections(app: &AppHandle) -> Vec<SavedConn> {
    connections_file(app).ok().and_then(|f| read_json(&f)).unwrap_or_default()
}

fn keyring_entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, id).map_err(|e| e.to_string())
}

/// Fills in a stored password / URL when the window left the field blank.
/// The secret is used here and never sent back to the window.
fn resolve_secrets(mut conn: Conn) -> Conn {
    let Some(id) = conn.id.clone() else { return conn };
    let need_pw = conn.password.as_deref().unwrap_or("").is_empty();
    let need_url = conn.connection_string.as_deref().unwrap_or("").is_empty();
    if !(need_pw || need_url) {
        return conn;
    }
    if let Ok(entry) = keyring_entry(&id) {
        if let Ok(json) = entry.get_password() {
            if let Ok(secret) = serde_json::from_str::<Secret>(&json) {
                if need_pw { conn.password = secret.password; }
                if need_url { conn.connection_string = secret.connection_string; }
            }
        }
    }
    conn
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn layout_file(app: &AppHandle, conn: &Conn) -> Result<PathBuf, String> {
    let key = match &conn.id {
        Some(id) => format!("id|{id}"),
        None => format!(
            "{}|{}|{}|{}|{}",
            conn.dialect,
            conn.host.clone().unwrap_or_default(),
            conn.port.clone().unwrap_or_default(),
            conn.database.clone().unwrap_or_default(),
            conn.file.clone().unwrap_or_default()
        ),
    };
    let hash = sha1_smol::Sha1::from(key).digest().to_string();
    Ok(data_dir(app)?.join("layouts").join(format!("{hash}.json")))
}

// ---------- commands ----------

#[tauri::command]
async fn db_list_schemas(conn: Conn) -> Result<SchemaList, String> {
    introspect::list_schemas(&resolve_secrets(conn)).await
}

#[tauri::command]
async fn db_introspect(conn: Conn, schemas: Vec<String>) -> Result<Model, String> {
    introspect::introspect(&resolve_secrets(conn), schemas).await
}

#[tauri::command]
fn connections_list(app: AppHandle) -> Vec<SavedConn> {
    load_connections(&app)
}

#[tauri::command]
fn connections_save(app: AppHandle, conn: Conn, remember: bool) -> Result<SavedConn, String> {
    let mut list = load_connections(&app);
    let id = conn.id.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let existing = list.iter().find(|c| c.id == id).cloned();
    let s = |v: &Option<String>| v.clone().unwrap_or_default();
    let mut entry = SavedConn {
        id: id.clone(),
        name: s(&conn.name),
        dialect: conn.dialect.clone(),
        host: s(&conn.host),
        port: s(&conn.port),
        database: s(&conn.database),
        user: s(&conn.user),
        ssl: conn.ssl.clone().unwrap_or_else(|| "disable".into()),
        file: s(&conn.file),
        use_url: conn.use_url.unwrap_or(false),
        last_schemas: conn.last_schemas.clone().or_else(|| existing.as_ref().map(|e| e.last_schemas.clone())).unwrap_or_default(),
        last_used: now_ms(),
        has_secret: false,
    };
    let secret = Secret {
        password: conn.password.clone().filter(|p| !p.is_empty()),
        connection_string: conn.connection_string.clone().filter(|p| !p.is_empty()),
    };
    let typed_secret = secret.password.is_some() || secret.connection_string.is_some();
    let entry_store = keyring_entry(&id)?;
    if remember && typed_secret {
        let json = serde_json::to_string(&secret).map_err(|e| e.to_string())?;
        entry_store.set_password(&json).map_err(|e| format!("Could not save the password in the credential store: {e}"))?;
        entry.has_secret = true;
    } else if remember && existing.as_ref().is_some_and(|e| e.has_secret) {
        entry.has_secret = true; // field left blank: keep the stored password
    } else if !remember {
        let _ = entry_store.delete_credential();
    }
    list.retain(|c| c.id != id);
    list.insert(0, entry.clone());
    list.truncate(30);
    write_json(&connections_file(&app)?, &list)?;
    Ok(entry)
}

#[tauri::command]
fn connections_delete(app: AppHandle, id: String) -> Result<bool, String> {
    if let Ok(e) = keyring_entry(&id) {
        let _ = e.delete_credential();
    }
    let list: Vec<SavedConn> = load_connections(&app).into_iter().filter(|c| c.id != id).collect();
    write_json(&connections_file(&app)?, &list)?;
    Ok(true)
}

#[tauri::command]
fn connections_can_encrypt() -> bool {
    keyring_entry("availability-check").is_ok()
}

#[tauri::command]
fn layout_load(app: AppHandle, conn: Conn) -> Result<Option<Value>, String> {
    Ok(read_json(&layout_file(&app, &conn)?))
}

#[tauri::command]
fn layout_save(app: AppHandle, conn: Conn, layout: Value) -> Result<bool, String> {
    write_json(&layout_file(&app, &conn)?, &layout)?;
    Ok(true)
}

#[tauri::command]
fn prefs_load(app: AppHandle) -> Result<Value, String> {
    Ok(read_json(&data_dir(&app)?.join("prefs.json")).unwrap_or_else(|| serde_json::json!({})))
}

#[tauri::command]
fn prefs_save(app: AppHandle, prefs: Value) -> Result<bool, String> {
    write_json(&data_dir(&app)?.join("prefs.json"), &prefs)?;
    Ok(true)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            db_list_schemas,
            db_introspect,
            connections_list,
            connections_save,
            connections_delete,
            connections_can_encrypt,
            layout_load,
            layout_save,
            prefs_load,
            prefs_save
        ])
        .run(tauri::generate_context!())
        .expect("error while running SchemaLens");
}
