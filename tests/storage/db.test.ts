import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, DB_BUSY_TIMEOUT_MS, getDb, initDb, initTestDb } from '../../src/storage/db.js';

const isWindows = process.platform === 'win32';

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

describe('database POSIX permissions', () => {
  const originalHome = process.env.HOME;
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), '311-voice-db-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    closeDb();
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates ~/.311-voice with 0o700 and complaints.db with 0o600', { skip: isWindows }, () => {
    const fakeHome = makeTempDir();
    process.env.HOME = fakeHome;

    getDb();

    const dataDir = join(fakeHome, '.311-voice');
    const dbFile = join(dataDir, 'complaints.db');
    assert.equal(modeOf(dataDir), 0o700);
    assert.equal(modeOf(dbFile), 0o600);
  });

  it('tightens pre-existing ~/.311-voice, complaints.db, and SQLite sidecars', { skip: isWindows }, () => {
    const fakeHome = makeTempDir();
    process.env.HOME = fakeHome;

    const dataDir = join(fakeHome, '.311-voice');
    const dbFile = join(dataDir, 'complaints.db');
    const sidecars = [`${dbFile}-wal`, `${dbFile}-shm`, `${dbFile}-journal`];

    // Create a real database in WAL mode first, then close and widen permissions on all files.
    const initialDb = getDb();
    initialDb.pragma('journal_mode = WAL');
    closeDb();

    chmodSync(dataDir, 0o755);
    chmodSync(dbFile, 0o644);
    for (const sidecar of sidecars) {
      writeFileSync(sidecar, '');
      chmodSync(sidecar, 0o644);
    }

    assert.equal(modeOf(dataDir), 0o755);
    assert.equal(modeOf(dbFile), 0o644);
    for (const sidecar of sidecars) {
      assert.equal(modeOf(sidecar), 0o644);
    }

    getDb();

    assert.equal(modeOf(dataDir), 0o700);
    assert.equal(modeOf(dbFile), 0o600);
    for (const sidecar of sidecars) {
      assert.equal(existsSync(sidecar), true, `expected ${sidecar} to exist`);
      assert.equal(modeOf(sidecar), 0o600);
    }
  });

  it('secures custom initDb path and sidecars without changing custom parent directory mode', { skip: isWindows }, () => {
    const customParent = makeTempDir();
    chmodSync(customParent, 0o755);

    const customDb = join(customParent, 'custom.db');
    const sidecars = [`${customDb}-wal`, `${customDb}-shm`, `${customDb}-journal`];

    const db = initDb(customDb);
    assert.equal(modeOf(customDb), 0o600);
    assert.equal(modeOf(customParent), 0o755);

    // Enable WAL mode, then widen permissions on the DB and sidecars and reopen.
    db.pragma('journal_mode = WAL');
    db.prepare(`INSERT INTO complaints (type, fields) VALUES ('noise', '{}')`).run();
    closeDb();

    chmodSync(customDb, 0o644);
    for (const sidecar of sidecars) {
      writeFileSync(sidecar, '');
      chmodSync(sidecar, 0o644);
    }

    initDb(customDb);

    assert.equal(modeOf(customParent), 0o755);
    assert.equal(modeOf(customDb), 0o600);
    for (const sidecar of sidecars) {
      assert.equal(existsSync(sidecar), true, `expected ${sidecar} to exist`);
      assert.equal(modeOf(sidecar), 0o600);
    }
  });

  it('keeps initTestDb (:memory:) unaffected', () => {
    const db = initTestDb();
    const row = db.prepare('SELECT 1 AS ok').get() as { ok: number };
    assert.equal(row.ok, 1);
    assert.equal(existsSync(':memory:'), false);
  });

  it('configures a 5,000 ms busy timeout on getDb and initTestDb', () => {
    const fakeHome = makeTempDir();
    process.env.HOME = fakeHome;
    assert.equal(getDb().pragma('busy_timeout', { simple: true }), DB_BUSY_TIMEOUT_MS);
    assert.equal(DB_BUSY_TIMEOUT_MS, 5_000);
    assert.equal(initTestDb().pragma('busy_timeout', { simple: true }), 5_000);
  });
});
