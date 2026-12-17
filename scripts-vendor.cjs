// Copies the browser build of elkjs (the layout engine) into the static frontend.
const fs = require('node:fs');
const path = require('node:path');
const src = path.join(__dirname, 'node_modules', 'elkjs');
const out = path.join(__dirname, 'src', 'vendor');
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(path.join(src, 'lib', 'elk.bundled.js'), path.join(out, 'elk.bundled.js'));
fs.copyFileSync(path.join(src, 'LICENSE.md'), path.join(out, 'elkjs-LICENSE.md'));
