// Pre-clean for `dist:win:local`. `win:verify:setup` globs every
// `FineVibe-Setup-*.exe` in `out/` and checks its FileVersion against
// `package.json`, so a stale installer from an older build fails the step of a
// newer one (measured 2026-12-05: an October 0.3.9-dev Setup failed a 4.0.0
// build's verify step). Only build outputs are removed — directories and
// anything unmatched (linux/, builder-debug.yml, latest.yml, kept-aside files)
// survive untouched.
import fs from 'node:fs';

const dir = 'out';
if (!fs.existsSync(dir)) {
  console.log('pre-clean: no out/ directory');
  process.exit(0);
}

fs.rmSync(`${dir}/win-unpacked`, { recursive: true, force: true });
const ARTIFACT = /^FineVibe-.*\.(exe|zip|blockmap)$/;
let removed = 0;
for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
  if (entry.isFile() && ARTIFACT.test(entry.name)) {
    fs.rmSync(`${dir}/${entry.name}`, { force: true });
    console.log(`pre-clean: removed ${entry.name}`);
    removed += 1;
  }
}
console.log(`pre-clean: out/win-unpacked cleared, ${removed} artifact file(s) removed`);
