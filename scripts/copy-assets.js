#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyFile(src, dest) {
  mkdirp(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  mkdirp(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist', 'renderer');

mkdirp(dist);

// index.html, the bundled stylesheet and its fonts are written by build-renderer.mjs.
copyFile(path.join(root, 'build', 'icon.png'), path.join(dist, 'icon.png'));
copyFile(path.join(root, 'CHANGELOG.md'), path.join(dist, 'CHANGELOG.md'));

copyDir(
  path.join(root, 'src', 'renderer', 'assets', 'providers'),
  path.join(dist, 'assets', 'providers')
);

console.log('Assets copied.');
