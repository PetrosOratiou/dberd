# dberd

**dberd** (database ERD) is a desktop app that connects to a database, reads its schema and
draws an interactive entity relationship diagram. It also reviews the schema for common
problems. Built with Tauri: the interface is plain HTML/CSS/JS and the backend is Rust.

Supports **PostgreSQL**, **MySQL / MariaDB** and **SQLite**.

Runs on Windows and Linux.

Windows release builds are small: a 2.7 MB installer (NSIS), a 4.2 MB MSI or a 6.6 MB standalone exe,
about 7 MB once installed. On Linux the binary is about 9 MB and the `.deb` about 4 MB; the
AppImage is about 100 MB because it carries its own libraries.

On Windows, Tauri uses the Microsoft Edge WebView2 runtime that ships with Windows 11. On older
Windows the installer downloads it if it's missing. On Linux it uses WebKitGTK.

## Build

Requirements: Node.js, Rust (1.94 or newer) and, on Windows, the Visual Studio C++ build tools.
On Linux you need Tauri's [system packages](https://v2.tauri.app/start/prerequisites/#linux) and
the D-Bus development files (`libdbus-1-dev` on Debian/Ubuntu, `dbus` on Arch).

```
npm install
npm run build -- --no-bundle
```

This builds a binary for the machine you run it on: `src-tauri/target/release/dberd`
(`dberd.exe` on Windows).

For development, `npm run dev` runs a debug build with the developer tools.

### Installers (optional)

```
npm run build
```

This also makes packages for your system, in `src-tauri/target/release/bundle`: an NSIS installer
and an MSI on Windows, an AppImage and a `.deb` on Linux. The first Linux build downloads the
AppImage tools from GitHub.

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
  tauri.linux.conf.json      Linux overrides: package formats
```

Rust crates: `tauri`, `tauri-plugin-dialog`, `tauri-plugin-opener`, `tokio-postgres` with
`postgres-native-tls`, `mysql_async`, `rusqlite` (SQLite compiled in), `keyring`, `serde`,
`base64`, `uuid`, `sha1_smol`. TLS goes through `native-tls`: SChannel on Windows,
OpenSSL on Linux.

## Title bar

The window has no system title bar. The toolbar acts as one:
- Drag the window by the logo, the empty space or the connection label. Double-click there to
  maximize or restore.
- Minimize, maximize/restore and close buttons sit at the right end.
- The ☰ button (or pressing Alt) opens the menu that used to be File/View.
- Keyboard shortcuts are handled by the page: Ctrl+O connect, Ctrl+R / F5 refresh, Ctrl+E export
  PNG, Ctrl+L auto layout, Ctrl+0 fit, Ctrl+= / Ctrl+- zoom, Ctrl+F find, F11 full screen.
  Web view keys that make no sense in an app (print, reload, find bar, back/forward) are blocked.

On Windows, resizing from the edges, the window shadow and Aero Snap (dragging to screen edges, Win+arrow
keys) still work. The Windows 11 Snap Layouts popup on the maximize button does not.

## Safety

- Read-only: queries run inside a `READ ONLY` transaction and only read the system catalog.
  SQLite files are opened read-only.
- Passwords are only saved if you tick "Remember password". They go to the system's credential
  store (service "dberd"), never into the app's JSON files, and are never sent back to the
  page. "Forget" (×) deletes the credential too. The store is:
  - Windows: Credential Manager.
  - macOS: Keychain.
  - Linux: the Secret Service, provided by GNOME Keyring, KWallet or KeePassXC, for example.
    How well passwords are protected on disk depends on that keyring: one with a blank
    password is not encrypted.
- If the credential store is missing or refuses the password, the connection is still saved
  without it and the app shows a warning. There is no plaintext fallback.
- The page runs under a strict Content Security Policy and gets no plugin APIs. File dialogs
  and file writes happen in Rust. The only window permissions are its own title-bar actions.
- App data (saved connections without secrets, layouts, preferences) lives in
  `%APPDATA%\local.dberd.app` on Windows and `~/.local/share/local.dberd.app` on Linux.

## Notes

- **MySQL without SSL:** the `mysql_async` driver always fetches the server's RSA key over an
  unencrypted connection when MySQL 8 asks for it, and has no way to turn that off. The connect
  dialog warns when SSL is off. Use SSL on networks you don't trust.
- **Debug builds** have test hooks driven by `DBERD_DEV_*` environment variables
  (auto-connect, window position for screenshots, export checks). They are compiled out of
  release builds.
