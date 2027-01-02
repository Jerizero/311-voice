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
import Database from 'better-sqlite3';
import { closeDb, getDb, initDb, initTestDb, resetDb } from '../../src/storage/db.js';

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

  it('configures a 5,000 ms busy_timeout on getDb, initDb, and initTestDb', () => {
    const fakeHome = makeTempDir();
    process.env.HOME = fakeHome;
    assert.equal(getDb().pragma('busy_timeout', { simple: true }), 5_000);

    const customDb = join(makeTempDir(), 'busy-timeout.db');
    assert.equal(initDb(customDb).pragma('busy_timeout', { simple: true }), 5_000);

    assert.equal(initTestDb().pragma('busy_timeout', { simple: true }), 5_000);
  });
});

describe('database schema and reset', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), '311-voice-db-schema-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    closeDb();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('initTestDb creates complaints table and omits conversations table', () => {
    const db = initTestDb();
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[]
    ).map(t => t.name);

    assert.deepEqual(tables, ['complaints']);
  });

  it('resetDb clears complaints without requiring a conversations table', () => {
    const db = initTestDb();
    db.prepare(`INSERT INTO complaints (type, fields) VALUES ('noise', '{}')`).run();

    const before = db.prepare('SELECT COUNT(*) AS count FROM complaints').get() as { count: number };
    assert.equal(before.count, 1);

    resetDb();

    const after = db.prepare('SELECT COUNT(*) AS count FROM complaints').get() as { count: number };
    assert.equal(after.count, 0);
  });

  it('opens pre-existing databases that already contain an empty conversations table cleanly', () => {
    const dir = makeTempDir();
    const legacyDbPath = join(dir, 'legacy-complaints.db');

    const legacyDb = new Database(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE complaints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        status TEXT DEFAULT 'draft',
        fields TEXT NOT NULL,
        confirmation_number TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        submitted_at TEXT
      );
      CREATE TABLE conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        complaint_id INTEGER REFERENCES complaints(id),
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now'))
      );
      INSERT INTO complaints (type, fields) VALUES ('illegal-parking', '{"location":"5th Ave"}');
    `);
    legacyDb.close();

    const reopened = initDb(legacyDbPath);
    const rows = reopened.prepare('SELECT type, fields FROM complaints').all() as {
      type: string;
      fields: string;
    }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].type, 'illegal-parking');

    // Legacy empty conversations table is preserved without destructive migration
    const conversationsTable = reopened
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversations'")
      .get() as { name: string } | undefined;
    assert.equal(conversationsTable?.name, 'conversations');

    // resetDb still clears complaints cleanly on the reopened legacy DB
    resetDb();
    const afterReset = reopened.prepare('SELECT COUNT(*) AS count FROM complaints').get() as {
      count: number;
    };
    assert.equal(afterReset.count, 0);
  });

  it('resetDb clears populated legacy conversations rows when foreign keys are enabled', () => {
    const dir = makeTempDir();
    const legacyDbPath = join(dir, 'legacy-populated.db');

    const legacyDb = new Database(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE complaints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        status TEXT DEFAULT 'draft',
        fields TEXT NOT NULL,
        confirmation_number TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        submitted_at TEXT
      );
      CREATE TABLE conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        complaint_id INTEGER REFERENCES complaints(id),
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now'))
      );
      INSERT INTO complaints (id, type, fields) VALUES (1, 'noise', '{"location":"Broadway"}');
      INSERT INTO conversations (complaint_id, role, content) VALUES (1, 'user', 'Loud music');
    `);
    legacyDb.close();

    const reopened = initDb(legacyDbPath);
    reopened.pragma('foreign_keys = ON');
    assert.equal(reopened.pragma('foreign_keys', { simple: true }), 1);

    resetDb();

    const complaintsAfter = reopened.prepare('SELECT COUNT(*) AS count FROM complaints').get() as {
      count: number;
    };
    const conversationsAfter = reopened
      .prepare('SELECT COUNT(*) AS count FROM conversations')
      .get() as { count: number };
    assert.equal(complaintsAfter.count, 0);
    assert.equal(conversationsAfter.count, 0);
  });
});
