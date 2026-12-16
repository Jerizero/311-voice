import Database, { type Database as DatabaseType } from 'better-sqlite3';
import { join } from 'path';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'fs';
import { homedir } from 'os';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
export const DB_BUSY_TIMEOUT_MS = 5_000;

let db: DatabaseType | null = null;
let dbPath: string | null = null;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS complaints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    status TEXT DEFAULT 'draft',
    fields TEXT NOT NULL,
    confirmation_number TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    submitted_at TEXT
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    complaint_id INTEGER REFERENCES complaints(id),
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_complaints_type ON complaints(type);
  CREATE INDEX IF NOT EXISTS idx_complaints_status ON complaints(status);
`;

/** Columns added after the original schema; applied idempotently on open. */
const MIGRATION_COLUMNS: Record<string, string> = {
  latitude: 'REAL',
  longitude: 'REAL',
  borough: 'TEXT',
  nyc_unique_key: 'TEXT',
  nyc_status: 'TEXT',
  nyc_checked_at: 'TEXT',
};

function runSchema(database: DatabaseType): void {
  for (const statement of SCHEMA.split(';').filter(s => s.trim())) {
    database.prepare(statement).run();
  }

  // Add tracking columns to pre-existing databases that predate them.
  const existing = new Set(
    (database.prepare('PRAGMA table_info(complaints)').all() as { name: string }[]).map(c => c.name)
  );
  for (const [col, type] of Object.entries(MIGRATION_COLUMNS)) {
    if (!existing.has(col)) {
      database.prepare(`ALTER TABLE complaints ADD COLUMN ${col} ${type}`).run();
    }
  }
}

function restrictDirPermissions(dirPath: string): void {
  if (process.platform === 'win32') return;
  chmodSync(dirPath, DIR_MODE);
}

function ensureSecureDbFile(filePath: string): void {
  if (process.platform === 'win32' || !filePath || filePath === ':memory:') return;
  if (!existsSync(filePath)) {
    closeSync(openSync(filePath, 'a', FILE_MODE));
  }
}

function restrictDbPermissions(filePath: string): void {
  if (process.platform === 'win32' || !filePath || filePath === ':memory:') return;
  for (const target of [filePath, ...SIDECAR_SUFFIXES.map(suffix => `${filePath}${suffix}`)]) {
    if (existsSync(target)) {
      chmodSync(target, FILE_MODE);
    }
  }
}

/** Get the database instance, creating it lazily if needed */
export function getDb(): DatabaseType {
  if (!db) {
    if (!dbPath) {
      const dataDir = join(homedir(), '.311-voice');
      if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true, mode: DIR_MODE });
      }
      restrictDirPermissions(dataDir);
      dbPath = join(dataDir, 'complaints.db');
    }
    ensureSecureDbFile(dbPath);
    db = new Database(dbPath, { timeout: DB_BUSY_TIMEOUT_MS });
    runSchema(db);
    restrictDbPermissions(dbPath);
  }
  return db;
}

/** Initialize with a custom database path (call before first getDb) */
export function initDb(customPath: string): DatabaseType {
  closeDb();
  dbPath = customPath;
  return getDb();
}

/** Initialize an in-memory database for testing */
export function initTestDb(): DatabaseType {
  closeDb();
  dbPath = ':memory:';
  db = new Database(':memory:', { timeout: DB_BUSY_TIMEOUT_MS });
  runSchema(db);
  return db;
}

/** Close the database connection */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
  dbPath = null;
}

/** Reset database state (for test isolation) */
export function resetDb(): void {
  if (db) {
    db.prepare('DELETE FROM conversations').run();
    db.prepare('DELETE FROM complaints').run();
  }
}
