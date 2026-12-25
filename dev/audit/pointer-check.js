#!/usr/bin/env node
// Audit tool: validate code pointers in markdown docs.
// Resolves `path.ts`, `path.ts:12`, `path.ts:12-49`, `dir/{a,b}.ts`, and the
// bare-basename shorthand docs use (`terminal-theme.ts` → src/renderer/terminal-theme.ts).
// Reports: unresolvable code pointers, pointers past EOF, ambiguous basenames.
// Drift rules (OPEN-63 + OPEN-141): a backticked UPPER_SNAKE constant before a
// cite must appear on the cited line(s); a backticked camelCase/PascalCase
// identifier (function/helper name, e.g. `boardReferencesMember`) is drift only
// when it is DECLARED IN THE CITED FILE and the cited lines hold neither the
// identifier nor its declaration line. Identifiers not declared in the cited
// file are cross-references to their own module - skipped.
// Usage: node dev/audit/pointer-check.js [docsDir=docs]
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const docsDir = path.resolve(root, process.argv[2] || 'docs');
const CODE = /\.(ts|tsx|js|mjs|cjs)$/;
const lenCache = new Map();
const textCache = new Map();

function fileLines(p) {
  if (!textCache.has(p)) {
    try { textCache.set(p, fs.readFileSync(path.resolve(root, p), 'utf8').split(/\r?\n/)); }
    catch { textCache.set(p, null); }
  }
  return textCache.get(p);
}

// OPEN-63: a cite that names an UPPER_SNAKE constant must point at a line that
// holds it. The constant is the nearest backticked one BEFORE the cite on the
// same doc line (a table row or a sentence), at most 80 chars back, with no
// file reference or `:N` shorthand in between (that names another target).
// OPEN-141: same window logic guards backticked camelCase/PascalCase
// identifiers (function/helper names) - drift only when the identifier is
// declared in the cited file and no cited line holds it. A name declared
// elsewhere is a cross-reference, not drift. Cites without either keep the
// EOF-only check.
const CONST_RE = /`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`/g;
// At least one internal case transition, so prose words and UPPER_SNAKE names never match.
const IDENT_RE = /`([A-Za-z][A-Za-z0-9]*(?:[A-Z][A-Za-z0-9]*)+)`/g;
const CITE_RE = /`[\w./-]+\.(?:ts|tsx|js|json|yml|yaml|sh|py)(?::\d+(?:[-,]\d+)*)?`/g;
// Nearest backticked token matching `re` before a cite, at most 80 chars back,
// killed by any intervening file reference or `:N` shorthand (another target).
function backtickedBefore(line, citeIndex, re) {
  const window = line.slice(Math.max(0, citeIndex - 80), citeIndex);
  let last = null;
  for (const m of window.matchAll(re)) last = m;
  if (!last) return null;
  const between = window.slice(last.index + last[0].length);
  if (/`[\w./-]+\.(?:ts|tsx|js)\b|`:\d/.test(between)) return null;
  return last[1];
}
function constantBefore(line, citeIndex) {
  return backtickedBefore(line, citeIndex, CONST_RE);
}
function identifierBefore(line, citeIndex) {
  return backtickedBefore(line, citeIndex, IDENT_RE);
}
function declaresIdent(line, ident) {
  const esc = ident.replace(/\$/g, '\\$');
  return new RegExp(`\\b(?:export\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:function|class|const|let|var|interface|type|enum|abstract\\s+class)\\s+${esc}\\b`).test(line) ||
    new RegExp(`^\\s*(?:public|private|protected|static|async|get|set|\\*)\\s+${esc}\\s*[(<:]`).test(line) ||
    new RegExp(`^\\s*(?:async\\s+)?${esc}\\s*[<(]`).test(line) ||
    new RegExp(`^\\s*${esc}\\s*:\\s*(?:async\\s*)?(?:function|\\()`).test(line);
}

function citedLines(rangePart) {
  return rangePart.split(',').flatMap((part) => {
    const [a, b] = part.split('-').map(Number);
    const out = [];
    for (let k = a; k <= (b || a); k++) out.push(k);
    return out;
  });
}

function linesOf(p) {
  if (!lenCache.has(p)) {
    try { lenCache.set(p, fs.readFileSync(path.resolve(root, p), 'utf8').split(/\r?\n/).length); }
    catch { lenCache.set(p, -1); }
  }
  return lenCache.get(p);
}

function expandBraces(spec) {
  const m = spec.match(/\{([^}]*)\}/);
  if (!m) return [spec];
  const out = [];
  for (const alt of m[1].split(',')) {
    const head = spec.slice(0, m.index), tail = spec.slice(m.index + m[0].length);
    for (const r of expandBraces(head + alt.trim() + tail)) out.push(r);
  }
  return out;
}

const INDEX = (() => {
  const byBase = new Map();
  const skip = new Set(['node_modules', '.git', 'dist', 'coverage', 'dev', 'build', '.flake-tmp']);
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!skip.has(e.name)) walk(path.join(d, e.name)); continue; }
      const rel = path.relative(root, path.join(d, e.name)).split(path.sep).join('/');
      if (!byBase.has(e.name)) byBase.set(e.name, []);
      byBase.get(e.name).push(rel);
    }
  })(root);
  return byBase;
})();

function resolve(cand, docDir) {
  const direct = [cand, path.relative(root, path.resolve(docDir, cand)).split(path.sep).join('/')];
  for (const d of direct) if (linesOf(d) !== -1) return { file: d };
  const base = cand.split('/').pop();
  let hits = INDEX.get(base) || [];
  if (cand.includes('/')) {
    const tail = cand.split('/').slice(0, -1).join('/');
    hits = hits.filter(p => p.includes(`/${tail}/${base}`) || p.startsWith(`${tail}/${base}`));
  }
  if (hits.length === 1) return { file: hits[0] };
  if (hits.length > 1) return { ambiguous: hits };
  return null;
}

const missing = [], stale = [], ambiguous = [], drift = [], dataOnly = new Set();
let total = 0, code = 0;

function walkDocs(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walkDocs(p); continue; }
    if (!e.name.endsWith('.md')) continue;
    const docDir = path.dirname(p);
    const text = fs.readFileSync(p, 'utf8');
    const cites = [];
    text.split(/\r?\n/).forEach((line, i) => {
      for (const m of line.matchAll(CITE_RE)) {
        cites.push({
          raw: m[0], docLine: i + 1,
          constant: constantBefore(line, m.index),
          identifier: identifierBefore(line, m.index),
        });
      }
    });
    for (const { raw, docLine, constant, identifier } of cites) {
      const spec = raw.replace(/`/g, '');
      const [filePart, rangePart] = spec.split(':');
      for (const cand of expandBraces(filePart)) {
        if (!cand.includes('.')) continue;
        total++;
        const r = resolve(cand, docDir);
        if (!r) {
          if (CODE.test(cand)) missing.push(`${path.relative(root, p)}: ${spec}`);
          else dataOnly.add(cand);
          continue;
        }
        if (r.ambiguous) {
          if (CODE.test(cand)) ambiguous.push(`${path.relative(root, p)}: ${spec} → ${r.ambiguous.join(', ')}`);
          continue;
        }
        if (!CODE.test(r.file) || !rangePart) continue;
        code++;
        const len = linesOf(r.file);
        const max = Math.max(...rangePart.split(/[-,]/).map(Number));
        if (max > len) { stale.push(`${path.relative(root, p)}: ${spec} — ${r.file} has ${len} lines`); continue; }
        const lines = citedLines(rangePart);
        const src = fileLines(r.file);
        if (src && constant && !lines.some((k) => (src[k - 1] || '').includes(constant))) {
          const decl = new RegExp(`\\b(?:const|let|var)\\s+${constant}\\b`);
          const at = src.findIndex((l) => decl.test(l));
          drift.push(`${path.relative(root, p)}:${docLine}: ${spec} (${constant}) — ${at >= 0 ? `declared at ${r.file}:${at + 1}` : `not declared in ${r.file}`}`);
          continue;
        }
        if (src && identifier && !lines.some((k) => (src[k - 1] || '').includes(identifier))) {
          const at = src.findIndex((l) => declaresIdent(l, identifier));
          if (at >= 0) drift.push(`${path.relative(root, p)}:${docLine}: ${spec} (${identifier}) — declared at ${r.file}:${at + 1}, not on any cited line`);
        }
      }
    }
  }
}

walkDocs(docsDir);
const uniq = a => [...new Set(a)];

// Entry-point check: a doc nobody navigates to is a doc that rots. Every markdown
// file in the folder must be named by the index (docs/README.md), or it is an
// orphan. This is the mechanical half of "the documentation has a clear entry
// point"; the other half is the rule in docs/README.md's own header.
const orphans = [];
const indexFile = path.join(docsDir, 'README.md');
if (fs.existsSync(indexFile)) {
  const index = fs.readFileSync(indexFile, 'utf8');
  for (const name of fs.readdirSync(docsDir).filter((n) => n.endsWith('.md') && n !== 'README.md')) {
    if (!index.includes(name)) orphans.push(`${path.relative(root, docsDir)}/${name} -- not linked from the index`);
  }
} else {
  orphans.push(`${path.relative(root, docsDir)}/README.md -- the index itself is missing`);
}
// The feature reference is split by topic: every docs/features/*.md file must
// be routed from FEATURES.md, or an agent following the router never finds it.
const featuresDir = path.join(docsDir, 'features');
const featuresRouter = path.join(docsDir, 'FEATURES.md');
if (fs.existsSync(featuresDir) && fs.existsSync(featuresRouter)) {
  const router = fs.readFileSync(featuresRouter, 'utf8');
  for (const name of fs.readdirSync(featuresDir).filter((n) => n.endsWith('.md'))) {
    if (!router.includes(`features/${name}`)) orphans.push(`${path.relative(root, featuresDir)}/${name} -- not routed from FEATURES.md`);
  }
}

console.log(`refs: ${total}  code-range checks: ${code}  unresolvable code pointers: ${uniq(missing).length}  past EOF: ${uniq(stale).length}  ambiguous: ${uniq(ambiguous).length}  constant drift: ${uniq(drift).length}  orphans: ${orphans.length}  non-code refs: ${dataOnly.size}`);
for (const m of uniq(missing)) console.log(`MISSING    ${m}`);
for (const s of uniq(stale)) console.log(`STALE      ${s}`);
for (const a of uniq(ambiguous)) console.log(`AMBIGUOUS  ${a}`);
for (const d of uniq(drift)) console.log(`DRIFT      ${d}`);
for (const o of orphans) console.log(`ORPHAN     ${o}`);
process.exit(uniq(missing).length + uniq(stale).length + uniq(drift).length + orphans.length ? 1 : 0);
