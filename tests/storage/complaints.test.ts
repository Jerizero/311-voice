import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { getDb, initDb } from '../../src/storage/db.js';
import {
  createComplaint,
  getComplaint,
  listComplaints,
  updateComplaint,
} from '../../src/storage/complaints.js';

describe('complaints storage', () => {
  before(() => setupTestDb());
  afterEach(() => cleanTestDb());
  after(() => teardownTestDb());

  it('updates complaint status and confirmation', () => {
    const c = createComplaint('illegal-parking', { location: '5th Ave', violationType: 'Double parked' });
    const updated = updateComplaint(c.id!, {
      status: 'confirmed',
      confirmationNumber: 'C1-1-1234567890',
      submittedAt: new Date('2026-02-08'),
    });
    assert.ok(updated);
    assert.equal(updated.status, 'confirmed');
    assert.equal(updated.confirmationNumber, 'C1-1-1234567890');
    assert.ok(updated.submittedAt);
  });

  it('round-trips JSON fields correctly', () => {
    const fields = {
      address: '123 "Quoted" St',
      locationType: 'Sidewalk',
      hasIssue: true,
      notes: null,
    };
    const c = createComplaint('snow-ice', fields);
    const fetched = getComplaint(c.id!);
    assert.ok(fetched);
    assert.equal(fetched.fields.address, '123 "Quoted" St');
    assert.equal(fetched.fields.hasIssue, true);
    assert.equal(fetched.fields.notes, null);
  });

  it('clears nycUniqueKey, nycStatus, and nycCheckedAt when updated with null', () => {
    const c = createComplaint('pothole', { location: '5th Ave', surface: 'Street/roadway' });
    const linked = updateComplaint(c.id!, {
      status: 'submitted',
      nycUniqueKey: '61234567',
      nycStatus: 'Open',
      nycCheckedAt: new Date('2026-03-01T12:00:00.000Z'),
    });
    assert.equal(linked?.nycUniqueKey, '61234567');
    assert.equal(linked?.nycStatus, 'Open');
    assert.ok(linked?.nycCheckedAt);

    const cleared = updateComplaint(c.id!, {
      nycUniqueKey: null,
      nycStatus: null,
      nycCheckedAt: null,
    });
    assert.ok(cleared);
    assert.equal(cleared.nycUniqueKey, null);
    assert.equal(cleared.nycStatus, null);
    assert.equal(cleared.nycCheckedAt, null);
  });

  it('falls back to {} when stored fields JSON is malformed or non-object', () => {
    const db = getDb();
    const insert = db.prepare(`INSERT INTO complaints (type, status, fields) VALUES ('snow-ice', 'draft', ?)`);
    for (const raw of ['{invalid json', 'null', '["array"]', '"string"', '42']) {
      const { lastInsertRowid } = insert.run(raw);
      const fetched = getComplaint(lastInsertRowid as number);
      assert.ok(fetched);
      assert.deepEqual(fetched.fields, {});
    }
    assert.equal(listComplaints().length, 5);
  });

  it('persists geocoded metadata atomically on createComplaint', () => {
    const c = createComplaint(
      'pothole',
      { location: '100 Main St' },
      { latitude: 40.7128, longitude: -74.006, borough: 'MANHATTAN' }
    );
    assert.equal(c.latitude, 40.7128);
    assert.equal(c.longitude, -74.006);
    assert.equal(c.borough, 'MANHATTAN');
  });

  it('persists nycRejectedKeys, deduplicates entries, and handles malformed values defensively', () => {
    const c = createComplaint('pothole', { location: '5th Ave', surface: 'Street/roadway' });
    assert.deepEqual(c.nycRejectedKeys, []);

    const updated = updateComplaint(c.id!, {
      nycRejectedKeys: ['8001', ' 8002 ', '8001', ''],
    });
    assert.deepEqual(updated?.nycRejectedKeys, ['8001', '8002']);

    for (const [raw, expected] of [
      ['not-valid-json', []],
      ['{"unexpected": true}', []],
      ['[123, null, "8003", "8003", "  "]', ['8003']],
      ['', []],
    ] as const) {
      getDb().prepare('UPDATE complaints SET nyc_rejected_keys = ? WHERE id = ?').run(raw, c.id!);
      assert.deepEqual(getComplaint(c.id!)?.nycRejectedKeys, expected);
    }
  });

  it('upgrades pre-existing databases without nyc_rejected_keys cleanly on open', () => {
    const dir = mkdtempSync(join(tmpdir(), '311-voice-rejected-keys-test-'));
    const legacyDbPath = join(dir, 'legacy.db');
    try {
      const legacy = new Database(legacyDbPath);
      legacy.exec(`
        CREATE TABLE complaints (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL,
          status TEXT DEFAULT 'draft',
          fields TEXT NOT NULL,
          confirmation_number TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          submitted_at TEXT,
          latitude REAL,
          longitude REAL,
          borough TEXT,
          nyc_unique_key TEXT,
          nyc_status TEXT,
          nyc_checked_at TEXT
        );
        INSERT INTO complaints (type, status, fields, nyc_unique_key)
        VALUES ('pothole', 'submitted', '{"location":"5th Ave"}', '5551');
      `);
      legacy.close();

      initDb(legacyDbPath);
      const migrated = getComplaint(1);
      assert.ok(migrated);
      assert.equal(migrated.nycUniqueKey, '5551');
      assert.deepEqual(migrated.nycRejectedKeys, []);

      const updated = updateComplaint(1, { nycUniqueKey: null, nycRejectedKeys: ['5551'] });
      assert.deepEqual(updated?.nycRejectedKeys, ['5551']);
    } finally {
      setupTestDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
