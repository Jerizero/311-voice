import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import {
  createComplaint,
  getComplaint,
  updateComplaint,
  batchUpdateComplaintTracking,
} from '../../src/storage/complaints.js';
import { getDb } from '../../src/storage/db.js';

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

  it('batchUpdateComplaintTracking persists updates in one transaction without SELECT read-backs', () => {
    const linked = createComplaint('pothole', { location: '5th Ave', surface: 'Street/roadway' });
    updateComplaint(linked.id!, { status: 'submitted', nycUniqueKey: '61000001', nycStatus: 'Open' });
    const unlinked = createComplaint('snow-ice', { address: '123 Main St', locationType: 'Sidewalk' });
    updateComplaint(unlinked.id!, { status: 'submitted' });

    const db = getDb();
    const origPrepare = db.prepare.bind(db);
    const preparedSql: string[] = [];
    db.prepare = ((sql: string) => {
      preparedSql.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare;

    const checkedAt = new Date('2026-03-05T15:00:00.000Z');
    try {
      batchUpdateComplaintTracking([
        { id: linked.id!, nycStatus: 'Closed', nycCheckedAt: checkedAt },
        { id: unlinked.id!, nycUniqueKey: '61000002', nycStatus: 'In Progress', nycCheckedAt: checkedAt },
      ]);
    } finally {
      db.prepare = origPrepare;
    }

    assert.ok(preparedSql.every((sql) => !/^\s*SELECT\b/i.test(sql)), `unexpected SELECT: ${preparedSql.join('; ')}`);
    const updatedLinked = getComplaint(linked.id!)!;
    assert.equal(updatedLinked.nycUniqueKey, '61000001');
    assert.equal(updatedLinked.nycStatus, 'Closed');
    assert.equal(updatedLinked.nycCheckedAt?.toISOString(), checkedAt.toISOString());

    const updatedUnlinked = getComplaint(unlinked.id!)!;
    assert.equal(updatedUnlinked.nycUniqueKey, '61000002');
    assert.equal(updatedUnlinked.nycStatus, 'In Progress');
    assert.equal(updatedUnlinked.nycCheckedAt?.toISOString(), checkedAt.toISOString());
  });
});
