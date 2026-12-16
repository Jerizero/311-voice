import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { getDb } from '../../src/storage/db.js';
import {
  createComplaint,
  getComplaint,
  listComplaints,
  saveComplaintDraft,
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

  it('falls back to {} when stored fields contain malformed or non-object JSON', () => {
    const db = getDb();
    for (const bad of ['{not valid json', 'null', '[1,2,3]', '"string"', '42']) {
      db.prepare(`INSERT INTO complaints (type, status, fields) VALUES ('snow-ice', 'draft', ?)`).run(bad);
    }
    const rows = listComplaints();
    assert.equal(rows.length, 5);
    for (const row of rows) {
      assert.deepEqual(row.fields, {});
    }
  });

  it('saveComplaintDraft persists metadata atomically and reuses existingId', () => {
    const first = saveComplaintDraft('snow-ice', { address: '123 Main St' }, { latitude: 40.7, longitude: -74.0, borough: 'MANHATTAN' });
    const retried = saveComplaintDraft('snow-ice', { address: '123 Main St' }, { latitude: 40.71, longitude: -74.01, borough: 'MANHATTAN' }, first.id);
    assert.equal(retried.id, first.id);
    assert.equal(retried.latitude, 40.71);
    assert.equal(listComplaints().length, 1);
  });
});
