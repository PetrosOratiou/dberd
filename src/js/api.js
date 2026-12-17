// Bridge to the Rust backend: window.api, implemented with Tauri commands
// (see src-tauri/src/lib.rs) and the current window's title-bar actions.
(function () {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const appWindow = window.__TAURI__.window.getCurrentWindow();

  async function call(cmd, args) {
    try {
      return await invoke(cmd, args);
    } catch (e) {
      throw new Error(typeof e === 'string' ? e : (e && e.message) || String(e));
    }
  }

  window.api = {
    listSchemas: (conn) => call('db_list_schemas', { conn }),
    introspect: (conn, schemas) => call('db_introspect', { conn, schemas }),
    rows: (conn, query) => call('db_rows', { conn, query }),
    listConnections: () => call('connections_list'),
    saveConnection: (conn, remember) => call('connections_save', { conn, remember }),
    deleteConnection: (id) => call('connections_delete', { id }),
    canEncrypt: () => call('connections_can_encrypt'),
    loadLayout: (conn) => call('layout_load', { conn }),
    saveLayout: (conn, layout) => call('layout_save', { conn, layout }),
    loadPrefs: () => call('prefs_load'),
    savePrefs: (prefs) => call('prefs_save', { prefs }),
    pickSqlite: () => call('dialog_pick_sqlite'),
    saveFile: (opts) => call('file_save', { opts }),
    revealFile: (path) => call('file_reveal', { path }),
    setTheme: (mode) => call('theme_set', { mode }),
    devConfig: () => call('dev_config'),
    devDone: (png, note) => call('dev_done', { png: png || null, note: note || null }),
    window: {
      minimize: () => appWindow.minimize(),
      toggleMaximize: () => appWindow.toggleMaximize(),
      isMaximized: () => appWindow.isMaximized(),
      toggleFullscreen: async () => appWindow.setFullscreen(!(await appWindow.isFullscreen())),
      close: () => appWindow.close(),
      onResized: (fn) => appWindow.onResized(fn),
      onFocusChanged: (fn) => appWindow.onFocusChanged(({ payload }) => fn(payload)),
    },
  };

  // No browser context menu (Reload, Inspect…) except in text fields
  document.addEventListener('contextmenu', (e) => {
    if (!e.target.closest('input, textarea, .details-body, .code, .dt-table')) e.preventDefault();
  });
})();
