# dberd

**dberd** (database ERD) is a desktop app that connects to a database, reads its schema and
draws an interactive entity relationship diagram. It also reviews the schema for common
problems and lets you browse and search the rows of any table or view. Built with Tauri: the
interface is plain HTML/CSS/JS and the backend is Rust.

Supports **PostgreSQL**, **MySQL / MariaDB** and **SQLite**. Runs on Windows and Linux.

![The diagram of a PostgreSQL database, with the table list on the left](docs/screenshots/overview.png)

## Features

- **Diagram:** tables, columns, types, keys and relationships in crow's foot notation. Dashed
  lines are optional (nullable) foreign keys.
- **Arrange it your way:** automatic layouts, or drag tables where you want them. Positions and
  hidden tables are remembered for each connection.
- **Table and relationship details:** columns, defaults, indexes, checks, estimated rows and size,
  and what references what.
- **Schema review:** finds missing primary keys, foreign keys without an index, mismatched types,
  duplicate or redundant indexes, likely missing foreign keys and more.
- **Data viewer:** browse any table or view a page at a time, with one search box across all
  columns.
- **Export:** PNG, SVG, Mermaid, DBML, a Markdown data dictionary or JSON.
- **Read-only:** it reads the system catalog, and table rows in the data viewer, and never
  changes your data.
- **Light and dark themes**, following your system by default.

## Download

Get dberd from the [Releases page](https://github.com/PetrosOratiou/dberd/releases). If nothing is
listed there yet, [build it yourself](#build).

| System | File |
|---|---|
| Windows | `-setup.exe` (installer), `.msi`, or `-portable.exe` to run it without installing |
| Debian / Ubuntu | `.deb` |
| Other Linux | `.AppImage`: make it executable with `chmod +x`, then run it |

The packages are for 64-bit Intel/AMD computers. The Windows files aren't code-signed, so
SmartScreen may show a warning the first time.

The downloads are small, at 3 to 7 MB. The exception is the AppImage, at about 85 MB, because it
carries its own libraries.

On Windows, Tauri uses the Microsoft Edge WebView2 runtime that ships with Windows 11. On older
Windows the installer downloads it if it's missing. On Linux it uses WebKitGTK.

## Using dberd

### 1. Connect

Click **Connect** (Ctrl+O), choose the database type and fill in the details. For PostgreSQL and
MySQL you can use a connection URL instead; for SQLite, pick the file. Tick **Remember password**
to keep it in your system's credential store. Connections you use are listed on the left:
double-click one to connect again, or click × to forget it.

![The connect dialog with a saved connection](docs/screenshots/connect.png)

Then choose which schemas to include and click **Build diagram**. A SQLite file opens directly.

### 2. Explore the diagram

- Drag the background to pan, scroll to zoom, and press Ctrl+0 to fit everything in the window.
- Drag a table to move it. **Auto layout** (Ctrl+L) arranges them all again, in the style chosen
  under **Layout**.
- Use **Show** to draw all columns, only keys or only table names, and **Types** to show or hide
  column types.
- In the **Tables** list, filter by table or column name (Ctrl+F), untick a table to hide it, or
  click one to jump to it.

Click a table to highlight its relationships and open its details. **Show only related** (or a
double-click on the table) hides everything else; **Show all** in the table list brings it back. Click a line to see what that
relationship means and what happens on delete and update. **View data** in the details opens
the table's rows in the [data viewer](#data-viewer).

![A selected table with its related tables highlighted and its details on the right](docs/screenshots/table.png)

### 3. Review the schema

The **Analysis** tab shows totals and a list of warnings and suggestions. Click one to go to the
table it's about.

![The Analysis tab with one warning and one suggestion](docs/screenshots/analysis.png)

### 4. Export and refresh

**Export** saves the diagram as an image, or the schema as Mermaid, DBML, Markdown or JSON. Hidden
tables are left out. After changing the database, press Ctrl+R to reload the schema; your
arrangement is kept.

The half-filled circle in the toolbar switches between the system, light and dark themes.

![The same diagram in the dark theme](docs/screenshots/dark.png)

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

### Releases

GitHub Actions builds the Linux and Windows packages (`.github/workflows/release.yml`). To release,
set the new version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json`,
commit, then push a matching tag such as `v1.2.3`. That creates a draft release to check and publish.

## Project layout

```
src/                         the interface (plain HTML/CSS/JS, no bundler)
  js/api.js                  bridge to the Rust commands (window.api)
  js/app.js                  the UI wiring
  js/diagram.js              SVG diagram: rendering, pan/zoom/drag, ELK layout, image export
  js/datatable.js            data table component: search box, rows, pager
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

## Data viewer

Select a table or view and click **View data** in the details panel. A window opens with the
rows, a page at a time:
- One search box matches text in any column (case-insensitive substring). `%` and `_` are
  matched literally. Matches are highlighted.
- The pager underneath has first/previous/next/last, a page number box and 25 to 250 rows
  per page. Rows are sorted by the primary key, so pages stay stable.
- The search and the count run in the database, so large tables are fine. Long values are cut
  at 2,000 characters, binary values show as the start of their hex form (`\x…`), and NULL is
  shown as NULL.
- Ctrl+F jumps to the search box, Ctrl+R reloads, Esc clears the search or closes the window.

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

- Read-only: every query runs inside a `READ ONLY` transaction. The diagram only needs the
  system catalog; the data viewer also reads table rows, so the user needs `SELECT` on the
  tables you want to browse. SQLite files are opened read-only.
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
  (auto-connect, window position for screenshots, export, title-bar and data viewer checks).
  They are compiled out of release builds.

## License

dberd is free and open source under the [MIT License](LICENSE). Third-party components, such as
the elkjs layout engine (Eclipse Public License 2.0), keep their own licenses.
