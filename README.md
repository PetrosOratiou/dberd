# dberd

**dberd** (database ERD) is a desktop app that connects to a database, reads its schema and
draws an interactive entity relationship diagram. It also reviews the schema for common
problems. Built with Tauri: the interface is plain HTML/CSS/JS and the backend is Rust.

Supports **PostgreSQL**, **MySQL / MariaDB** and **SQLite**.

Release builds are small: a 2.7 MB installer (NSIS), a 4.2 MB MSI or a 6.6 MB standalone exe,
about 7 MB once installed.

Tauri uses the Microsoft Edge WebView2 runtime that ships with Windows 11. On older Windows
the installer downloads it if it's missing.

## Build

Requirements: Node.js, Rust (1.94 or newer) and the Visual Studio C++ build tools.

```
npm install
npm run build      # release exe + installers in src-tauri/target/release[/bundle]
npm run dev        # debug build with the developer tools
```

## Layout

```
src/                         the interface (plain HTML/CSS/JS, no bundler)
  js/api.js                  bridge to the Rust commands (window.api)
  js/app.js                  the UI wiring
  js/diagram.js              SVG diagram: rendering, pan/zoom/drag, ELK layout, image export
  js/analysis.js             schema checks and statistics
  js/exporters.js            Mermaid, DBML, Markdown, JSON
  vendor/                    elkjs layout engine, copied from node_modules by `npm run vendor`
src-tauri/
  src/lib.rs                 commands, saved connections, menus, file dialogs
  src/introspect/            mod.rs (schema model) + postgres.rs, mysql.rs, sqlite.rs
  capabilities/default.json  what the page may call: only the app's commands and menu events
  tauri.conf.json            window, Content Security Policy, bundling
```

Rust crates: `tauri`, `tauri-plugin-dialog`, `tauri-plugin-opener`, `tokio-postgres` with
`postgres-native-tls`, `mysql_async`, `rusqlite` (SQLite compiled in), `keyring`, `serde`,
`base64`, `uuid`, `sha1_smol`. TLS uses Windows' own SChannel through `native-tls`.

## Title bar

The window has no Windows title bar. The toolbar acts as one:
- Drag the window by the logo, the empty space or the connection label. Double-click there to
  maximize or restore.
- Minimize, maximize/restore and close buttons sit at the right end.
- The ☰ button (or pressing Alt) opens the menu that used to be File/View.
- Keyboard shortcuts are handled by the page: Ctrl+O connect, Ctrl+R / F5 refresh, Ctrl+E export
  PNG, Ctrl+L auto layout, Ctrl+0 fit, Ctrl+= / Ctrl+- zoom, Ctrl+F find, F11 full screen.
  Web view keys that make no sense in an app (print, reload, find bar, back/forward) are blocked.

Resizing from the edges, the window shadow and Aero Snap (dragging to screen edges, Win+arrow
keys) still work. The Windows 11 Snap Layouts popup on the maximize button does not.

## Safety

- Read-only: queries run inside a `READ ONLY` transaction and only read the system catalog.
  SQLite files are opened read-only.
- Passwords are only saved if you tick "Remember password". They go to Windows Credential
  Manager (service "dberd"), never into the app's JSON files, and are never sent back
  to the page. "Forget" (×) deletes the credential too.
- The page runs under a strict Content Security Policy and gets no plugin APIs. File dialogs
  and file writes happen in Rust. The only window permissions are its own title-bar actions.
- App data (saved connections without secrets, layouts, preferences) lives in
  `%APPDATA%\local.dberd.app`.

## Notes

- **MySQL without SSL:** the `mysql_async` driver always fetches the server's RSA key over an
  unencrypted connection when MySQL 8 asks for it, and has no way to turn that off. The connect
  dialog warns when SSL is off. Use SSL on networks you don't trust.
- **Debug builds** have test hooks driven by `DBERD_DEV_*` environment variables
  (auto-connect, window position for screenshots, export checks). They are compiled out of
  release builds.
