#!/usr/bin/env node
// Audit tool: derive docs/index.json from the docs themselves.
// Every field is read out of the file, so the manifest cannot drift from the prose:
// `--check` regenerates it and fails when the committed copy differs.
// Usage: node dev/audit/docs-manifest.js [--check]
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const OUT = path.join(root, 'docs', 'index.json');

function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (e.name.endsWith('.md')) acc.push(p);
  }
  return acc;
}

function entry(abs) {
  const src = fs.readFileSync(abs, 'utf8');
  const lines = src.split(/\r?\n/);
  const rel = path.relative(root, abs).split(path.sep).join('/');
  const readWhen = [];
  // Strip the blockquote prefix from EVERY captured line, not just the first
  // one: continuation lines of the quote would otherwise leak `>` tokens into
  // the joined read_when string.
  const stripQuote = (l) => l.replace(/^\s*(>\s?)+/, '').trim();
  let capturing = false;
  for (const l of lines) {
    if (/^\s*(>\s?)*\*\*Read this when\*\*/.test(l)) { capturing = true; readWhen.push(stripQuote(l)); continue; }
    if (capturing) {
      const bare = stripQuote(l);
      if (!bare) break;
      readWhen.push(bare);
      if (readWhen.length > 6) break;
    }
  }
  const sections = lines.filter((l) => /^##\s/.test(l)).map((l) => l.replace(/^##\s+/, '').trim());
  const targets = new Set();
  for (const m of src.matchAll(/`([\w./-]+\.(?:ts|tsx|js|mjs|cjs))(?::\d+(?:[-,]\d+)*)?`/g)) targets.add(m[1]);
  return {
    path: rel,
    size_bytes: Buffer.byteLength(src),
    lines: lines.length,
    read_when: readWhen.join(' ').replace(/\*\*/g, '').trim(),
    sections,
    code_targets: [...targets].sort(),
  };
}

const docs = walk(path.join(root, 'docs'));
const manifest = { generated_by: 'dev/audit/docs-manifest.js', docs_size_bytes: 0, docs: [] };
for (const f of docs.sort()) manifest.docs.push(entry(f));
manifest.docs_size_bytes = manifest.docs.reduce((s, d) => s + d.size_bytes, 0);

const text = JSON.stringify(manifest, null, 2) + '\n';
if (process.argv.includes('--check')) {
  let current = null;
  try { current = fs.readFileSync(OUT, 'utf8'); } catch { /* absent */ }
  if (current !== text) {
    console.log('docs:index STALE — run: node dev/audit/docs-manifest.js');
    process.exit(1);
  }
  console.log(`docs:index ok (${manifest.docs.length} docs, ${manifest.docs_size_bytes} bytes)`);
} else {
  fs.writeFileSync(OUT, text);
  console.log(`docs:index written (${manifest.docs.length} docs, ${manifest.docs_size_bytes} bytes)`);
}
