import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  migrateLegacyUserData,
  retireLegacyUserData,
  getLegacyRetirementStatus,
  RETIRE_GRACE_MS,
  type MigrationLedgerRecord,
} from './userdata-migration';

// SA-P2-9 crash injection: the ESM fs namespace is not spy-able, so wrap
// writeSync (the copy primitive the atomic copy exercises; writeFileSync
// goes straight to native bindings and is untouched). $realWriteSync lets
// the crash mock land a partial write before throwing.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    $realWriteSync: actual.writeSync,
    writeSync: vi.fn(actual.writeSync),
    readdirSync: vi.fn(actual.readdirSync),
  };
});

const $realWriteSync = (fs as unknown as { $realWriteSync: typeof fs.writeSync }).$realWriteSync;

const dirs: string[] = [];
function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-migration-test-'));
  dirs.push(root);
  return root;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function layout(root: string) {
  // Simulates an install under the pre-cutover identity:
  //   home/.vibeyard/state.json + nested profile tree
  //   appData/Vibeyard/... userData incl. browser partitions
  const home = path.join(root, 'home');
  const appData = path.join(root, 'appData');
  const legacyHome = path.join(home, '.vibeyard');
  const legacyUserData = path.join(appData, 'Vibeyard');
  write(path.join(legacyHome, 'state.json'), '{"projects":[]}');
  write(path.join(legacyHome, 'profiles', 'work', 'mcp.json'), '{}');
  write(path.join(legacyUserData, 'Local State'), 'chromium');
  write(path.join(legacyUserData, 'Partitions', 'finevibe-browser-iso-s1', 'Cookies'), 'keep');
  write(path.join(legacyUserData, 'Partitions', 'vibeyard-browser-iso-old', 'Cookies'), 'stale');
  write(path.join(legacyUserData, 'indexeddb', 'level'), 'index');
  return { home, appData, legacyHome, legacyUserData, userData: path.join(appData, 'finevibe') };
}

describe('migrateLegacyUserData', () => {
  it('copies the legacy home and userData trees into the finevibe locations', () => {
    const root = tmpRoot();
    const { home, appData, userData } = layout(root);

    const report = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(report.home.source).toBe(path.join(home, '.vibeyard'));
    expect(report.appData.source).toBe(path.join(appData, 'Vibeyard'));
    expect(fs.readFileSync(path.join(home, '.finevibe', 'state.json'), 'utf8')).toBe('{"projects":[]}');
    expect(fs.readFileSync(path.join(home, '.finevibe', 'profiles', 'work', 'mcp.json'), 'utf8')).toBe('{}');
    expect(fs.readFileSync(path.join(userData, 'Local State'), 'utf8')).toBe('chromium');
    expect(fs.readFileSync(path.join(userData, 'indexeddb', 'level'), 'utf8')).toBe('index');
    expect(report.home.errors).toEqual([]);
    expect(report.appData.errors).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('keeps the copies private to the user', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyHome } = layout(root);
    fs.chmodSync(path.join(legacyHome, 'state.json'), 0o644);

    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(fs.statSync(path.join(home, '.finevibe')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(home, '.finevibe', 'state.json')).mode & 0o777).toBe(0o600);
  });

  it('purges old-prefix browser partitions instead of copying them', () => {
    const root = tmpRoot();
    const { home, appData, userData } = layout(root);

    const report = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(report.appData.purged).toBe(1);
    expect(fs.existsSync(path.join(userData, 'Partitions', 'vibeyard-browser-iso-old'))).toBe(false);
    expect(fs.existsSync(path.join(userData, 'Partitions', 'finevibe-browser-iso-s1', 'Cookies'))).toBe(true);
  });

  it('never overwrites newer destination files; merges only missing ones', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyHome, legacyUserData } = layout(root);
    write(path.join(home, '.finevibe', 'state.json'), '{"projects":["new"]}');
    write(path.join(userData, 'Local State'), 'newer');
    write(path.join(legacyHome, 'agentmemory.log'), 'daemon');
    void legacyUserData;

    const report = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(fs.readFileSync(path.join(home, '.finevibe', 'state.json'), 'utf8')).toBe('{"projects":["new"]}');
    expect(fs.readFileSync(path.join(userData, 'Local State'), 'utf8')).toBe('newer');
    expect(fs.readFileSync(path.join(home, '.finevibe', 'agentmemory.log'), 'utf8')).toBe('daemon');
    expect(report.home.skipped).toBeGreaterThan(0);
  });

  it('is idempotent: the marker short-circuits later launches', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyHome } = layout(root);

    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    write(path.join(legacyHome, 'late.json'), 'after-marker');

    const second = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(second.home.copied).toBe(0);
    expect(second.appData.copied).toBe(0);
    expect(fs.existsSync(path.join(home, '.finevibe', 'late.json'))).toBe(false);
  });

  it('is a no-op when no legacy tree exists', () => {
    const root = tmpRoot();
    const home = path.join(root, 'home');
    const appData = path.join(root, 'appData');
    const userData = path.join(appData, 'finevibe');

    const report = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(report.home.source).toBeNull();
    expect(report.appData.source).toBeNull();
    expect(fs.existsSync(path.join(home, '.finevibe'))).toBe(false);
  });

  it('records per-file failures and keeps walking (locked-file degradation)', () => {
    const root = tmpRoot();
    const { home, appData, userData } = layout(root);
    // Destination has a FILE where the source has a DIRECTORY: mkdirSync of
    // the nested destination parent fails (ENOTDIR/EEXIST on every platform)
    // -> recorded per-file, walk continues.
    write(path.join(home, '.finevibe', 'profiles'), 'squatter');

    const report = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(report.home.errors.length).toBe(1);
    expect(report.home.errors[0]).toContain(path.join('profiles', 'work', 'mcp.json'));
    // The rest of the tree still migrated.
    expect(fs.existsSync(path.join(home, '.finevibe', 'state.json'))).toBe(true);
    // Marker is NOT written when files failed, so a later launch retries them.
    expect(fs.existsSync(path.join(home, '.finevibe', '.finevibe-migrated'))).toBe(false);
  });

  // 'Vibeyard' and 'vibeyard' are one directory only on Windows; on a
  // case-sensitive FS the dev tree is a third tree the migration never sees.
  it.runIf(process.platform === 'win32')('migrates from the dev lowercase userData tree when present', () => {
    // Windows filesystems are case-insensitive: 'Vibeyard' and 'vibeyard'
    // are the same dir there, so assert the migration ran from the dev-named
    // tree, not which candidate path won the lookup.
    const root = tmpRoot();
    const { home, appData, userData } = layout(root);
    const dev = path.join(appData, 'vibeyard');
    write(path.join(dev, 'probe-cache.json'), 'dev');

    const report = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(['Vibeyard', 'vibeyard']).toContain(path.basename(String(report.appData.source)));
    expect(fs.readFileSync(path.join(userData, 'probe-cache.json'), 'utf8')).toBe('dev');
  });
});

// --- SA-P2-9: migration crash window (atomic copy) -----------------------

/** Make every copyFileAtomically payload write land one byte and then
 * throw: simulates the process dying mid-copy. Returns a restore fn. */
function crashMidTmpCopy(): () => void {
  const writeMock = vi.mocked(fs.writeSync);
  writeMock.mockImplementation(((fd, buffer) => {
    // During a migration pass fs.writeSync is called ONLY by
    // copyFileAtomically (writeFileSync bypasses the export), so scope by
    // call site, not fd.
    if (typeof buffer !== 'string') $realWriteSync(fd, buffer, 0, 1); // one durable byte
    throw new Error('power loss mid-copy');
  }) as typeof fs.writeSync);
  return () => writeMock.mockReset();
}

function tmpResidues(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.migrating.tmp'));
}

describe('migration crash window (SA-P2-9)', () => {
  it('mid-copy crash leaves no truncated destination; legacy tree untouched', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyHome } = layout(root);

    const restore = crashMidTmpCopy();
    let report;
    try {
      report = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    } finally {
      restore();
    }

    // Every copy failed mid-tmp-write and was recorded; the walk continued.
    expect(report.home.errors.join('\n')).toContain('state.json');
    // The dest tree exists but holds NO truncated state.json: dest-wins can
    // never freeze a partial snapshot in place.
    expect(fs.existsSync(path.join(home, '.finevibe', 'state.json'))).toBe(false);
    // Legacy tree fully intact (copy, never move).
    expect(fs.readFileSync(path.join(legacyHome, 'state.json'), 'utf8')).toBe('{"projects":[]}');
    // No marker on a failed pass: the next launch re-walks and re-copies.
    expect(fs.existsSync(path.join(home, '.finevibe', '.finevibe-migrated'))).toBe(false);
  });

  it('successful copy lands atomically: tmp renamed, no residue', () => {
    const root = tmpRoot();
    const { home, appData, userData } = layout(root);

    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(fs.readFileSync(path.join(home, '.finevibe', 'state.json'), 'utf8')).toBe('{"projects":[]}');
    // The tmp sibling is consumed by the rename - a clean pass leaves none.
    expect(tmpResidues(path.join(home, '.finevibe'))).toEqual([]);
    expect(tmpResidues(userData)).toEqual([]);
  });

  it('restart after a mid-copy crash re-copies cleanly', () => {
    const root = tmpRoot();
    const { home, appData, userData } = layout(root);

    const restore = crashMidTmpCopy();
    try {
      migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    } finally {
      restore();
    }
    expect(fs.existsSync(path.join(home, '.finevibe', 'state.json'))).toBe(false);

    const second = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(second.home.errors).toEqual([]);
    expect(second.home.alreadyMigrated).toBe(false);
    expect(fs.readFileSync(path.join(home, '.finevibe', 'state.json'), 'utf8')).toBe('{"projects":[]}');
    expect(fs.readFileSync(path.join(home, '.finevibe', 'profiles', 'work', 'mcp.json'), 'utf8')).toBe('{}');
    // The crashed 1-byte tmp siblings were truncated by 'w' and consumed by
    // the rename: none linger.
    expect(tmpResidues(path.join(home, '.finevibe'))).toEqual([]);
    expect(fs.existsSync(path.join(home, '.finevibe', '.finevibe-migrated'))).toBe(true);
  });
});

// --- A3: migration ledger + retirement -----------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
/** Comfortably past RETIRE_GRACE_MS. */
const GRACE_ELAPSED = RETIRE_GRACE_MS + 2 * DAY_MS;

function readLedgerFile(userData: string): MigrationLedgerRecord[] {
  return JSON.parse(fs.readFileSync(path.join(userData, '.finevibe-migrations.json'), 'utf8')).migrations;
}

/** Backdate one ledger record, simulating `ageMs` of wall time passing. */
function ageLedger(userData: string, id: string, ageMs: number): void {
  const file = path.join(userData, '.finevibe-migrations.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const record = raw.migrations.find((r: MigrationLedgerRecord) => r.id === id);
  record.completedAt = new Date(Date.now() - ageMs).toISOString();
  fs.writeFileSync(file, JSON.stringify(raw));
  // The legacy files predate the copy, as they do on a real install.
  const before = new Date(Date.now() - ageMs - 60_000);
  for (const rel of fs.readdirSync(record.from, { recursive: true, encoding: 'utf8' })) {
    fs.utimesSync(path.join(record.from, rel), before, before);
  }
}

describe('migration ledger (A3)', () => {
  it('records fileCount/copiedBytes for every clean copy pass', () => {
    const root = tmpRoot();
    const { home, appData, userData } = layout(root);

    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    const ledger = readLedgerFile(userData);
    const appDataRec = ledger.find((r) => r.id === 'appData')!;
    expect(appDataRec.from).toBe(path.join(appData, 'Vibeyard'));
    expect(appDataRec.to).toBe(userData);
    // Local State + iso Cookies + indexeddb/level; the purged stale
    // partition is NOT counted (it never lands at the destination).
    expect(appDataRec.fileCount).toBe(3);
    expect(appDataRec.copiedBytes).toBeGreaterThan(0);
    const homeRec = ledger.find((r) => r.id === 'home')!;
    expect(homeRec.fileCount).toBe(2);
    expect(homeRec.copiedBytes).toBeGreaterThan(0);
  });

  it('is idempotent: a later launch never rewrites the verified record', () => {
    const root = tmpRoot();
    const { home, appData, userData } = layout(root);
    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    const first = readLedgerFile(userData).find((r) => r.id === 'appData')!;

    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    expect(readLedgerFile(userData).find((r) => r.id === 'appData')).toEqual(first);
  });
});

describe('retireLegacyUserData (A3)', () => {
  it('keeps the legacy tree while the grace has not elapsed', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyUserData } = layout(root);
    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });

    const entries = retireLegacyUserData({ userDataDir: userData, appDataDir: appData });

    const entry = entries.find((e) => e.id === 'appData')!;
    expect(entry.outcome).toBe('kept');
    expect(entry.reason).toContain('grace not elapsed');
    expect(fs.existsSync(legacyUserData)).toBe(true);
  });

  it('keeps the legacy tree when the opt-out file is present', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyUserData } = layout(root);
    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    ageLedger(userData, 'appData', GRACE_ELAPSED);
    write(path.join(userData, 'retire-legacy-user-data.off'), 'user said no');

    const entries = retireLegacyUserData({ userDataDir: userData, appDataDir: appData });

    const entry = entries.find((e) => e.id === 'appData')!;
    expect(entry.outcome).toBe('kept');
    expect(entry.reason).toContain('opt-out');
    expect(fs.existsSync(legacyUserData)).toBe(true);
  });

  it('keeps the legacy tree when the destination integrity check fails', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyUserData } = layout(root);
    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    ageLedger(userData, 'appData', GRACE_ELAPSED);
    // Destination lost files since the copy: dest count < record count.
    fs.rmSync(path.join(userData, 'indexeddb'), { recursive: true, force: true });
    fs.rmSync(path.join(userData, 'Local State'), { force: true });

    const entries = retireLegacyUserData({ userDataDir: userData, appDataDir: appData });

    const entry = entries.find((e) => e.id === 'appData')!;
    expect(entry.outcome).toBe('kept');
    expect(entry.reason).toContain('integrity');
    expect(fs.existsSync(legacyUserData)).toBe(true);
  });

  it('marks a pre-ledger copy unverified and never retires it', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyUserData } = layout(root);
    // An OLD code version did the copy: marker present, no ledger. The
    // destination is even missing every file - an integrity walk would
    // fail - so only the unverified gate may keep this tree alive.
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(path.join(userData, '.finevibe-migrated'), 'pre-ledger copy');

    const report = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    expect(report.appData.alreadyMigrated).toBe(true);
    const rec = readLedgerFile(userData).find((r) => r.id === 'appData')!;
    expect(rec.fileCount).toBe(-1);
    ageLedger(userData, 'appData', GRACE_ELAPSED);

    const entries = retireLegacyUserData({ userDataDir: userData, appDataDir: appData });

    const entry = entries.find((e) => e.id === 'appData')!;
    expect(entry.outcome).toBe('unverified');
    expect(fs.existsSync(legacyUserData)).toBe(true);
  });

  it('removes the legacy userData tree after grace + integrity, logs it, and never touches the home tree', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyHome, legacyUserData } = layout(root);
    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    ageLedger(userData, 'appData', GRACE_ELAPSED);
    ageLedger(userData, 'home', GRACE_ELAPSED);

    const entries = retireLegacyUserData({ userDataDir: userData, appDataDir: appData });

    // Home records are out of retirement scope: silent skip, no entry.
    expect(entries.map((e) => e.id)).toEqual(['appData']);
    const appDataEntry = entries[0]!;
    expect(appDataEntry.outcome).toBe('removed');
    expect(appDataEntry.bytesFreed).toBeGreaterThan(0);
    expect(fs.existsSync(legacyUserData)).toBe(false);
    // The home tree is structurally out of scope (legacy-import.ts reads it).
    expect(fs.existsSync(legacyHome)).toBe(true);
    // Audit log written and readable through the exported status API.
    const log = getLegacyRetirementStatus(userData);
    expect(log).toHaveLength(1);
    expect(log[0]!.outcome).toBe('removed');
    expect(log[0]!.from).toBe(legacyUserData);
  });

  it('keeps the legacy tree when the old app wrote to it after the copy', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyUserData } = layout(root);
    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    ageLedger(userData, 'appData', GRACE_ELAPSED);
    write(path.join(legacyUserData, 'indexeddb', 'level'), 'written last week');

    const [entry] = retireLegacyUserData({ userDataDir: userData, appDataDir: appData });

    expect(entry).toMatchObject({ outcome: 'kept', reason: expect.stringContaining('used since the copy') });
    expect(fs.existsSync(legacyUserData)).toBe(true);
  });

  it('an unreadable folder fails the copy pass and blocks the deletion', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyUserData } = layout(root);
    const locked = path.join(legacyUserData, 'indexeddb');
    const readdir = vi.mocked(fs.readdirSync);
    const realReaddir = readdir.getMockImplementation()! as (dir: string, opts: unknown) => unknown;
    const refuse = () => readdir.mockImplementation(((dir: string, opts: unknown) => {
      if (dir === locked) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realReaddir(dir, opts);
    }) as never);
    const allow = () => readdir.mockImplementation(realReaddir as never);

    refuse();
    const report = migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    expect(report.appData.errors).toEqual([expect.stringContaining('indexeddb')]);
    expect(fs.existsSync(path.join(userData, '.finevibe-migrated'))).toBe(false);
    allow();

    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    ageLedger(userData, 'appData', GRACE_ELAPSED);
    refuse();
    const [entry] = retireLegacyUserData({ userDataDir: userData, appDataDir: appData });
    allow();
    expect(entry).toMatchObject({ outcome: 'kept', reason: expect.stringContaining('could not be read') });
    expect(fs.existsSync(legacyUserData)).toBe(true);
  });

  it('second launch is a no-op: no entries, audit log unchanged', () => {
    const root = tmpRoot();
    const { home, appData, userData, legacyUserData } = layout(root);
    migrateLegacyUserData({ homedir: home, appDataDir: appData, userDataDir: userData });
    ageLedger(userData, 'appData', GRACE_ELAPSED);
    retireLegacyUserData({ userDataDir: userData, appDataDir: appData });
    expect(fs.existsSync(legacyUserData)).toBe(false);
    const logFile = path.join(userData, 'legacy-retirement.json');
    const logBefore = fs.readFileSync(logFile, 'utf8');

    const entries = retireLegacyUserData({ userDataDir: userData, appDataDir: appData });

    expect(entries).toEqual([]);
    expect(fs.readFileSync(logFile, 'utf8')).toBe(logBefore);
  });

  it('is a no-op with no ledger (fresh install, nothing ever migrated)', () => {
    const root = tmpRoot();
    const userData = path.join(root, 'appData', 'finevibe');
    fs.mkdirSync(userData, { recursive: true });
    expect(retireLegacyUserData({ userDataDir: userData, appDataDir: path.join(root, 'appData') })).toEqual([]);
    expect(getLegacyRetirementStatus(userData)).toEqual([]);
  });
});
