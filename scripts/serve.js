#!/usr/bin/env node
// scripts/serve.js — preview the site locally, as GitHub Pages will serve it.
//   node scripts/serve.js [port]      then open http://localhost:8765/
const http = require('http'), fs = require('fs'), path = require('path');
const DOCS = path.resolve(__dirname, '..', 'docs');
const PORT = +process.argv[2] || 8765;
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(DOCS, path.normalize(p));
  if (!file.startsWith(DOCS)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}).listen(PORT, () => console.log(`serving docs/ at http://localhost:${PORT}/`));
