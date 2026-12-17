mod introspect;

use introspect::{Conn, Model, SchemaList};

// ---------- commands ----------

#[tauri::command]
async fn db_list_schemas(conn: Conn) -> Result<SchemaList, String> {
    introspect::list_schemas(&conn).await
}

#[tauri::command]
async fn db_introspect(conn: Conn, schemas: Vec<String>) -> Result<Model, String> {
    introspect::introspect(&conn, schemas).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            db_list_schemas,
            db_introspect
        ])
        .run(tauri::generate_context!())
        .expect("error while running SchemaLens");
}
