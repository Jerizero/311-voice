import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import {
  createComplaint,
  getComplaint,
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

  it('rejects invalid complaint types, dangerous keys, and non-primitive field values', () => {
    assert.throws(() => createComplaint('constructor' as unknown as 'snow-ice', { address: '123 Main St' }), /Invalid complaint type/);
    assert.throws(() => createComplaint('unknown-type' as unknown as 'snow-ice', { address: '123 Main St' }), /Invalid complaint type/);
    assert.throws(() => createComplaint('snow-ice', { address: { nested: true } as unknown as string }), /expected string, boolean, or null/);
    assert.throws(() => createComplaint('snow-ice', JSON.parse('{"__proto__":{"x":1}}')), /Invalid complaint field name/);

    const c = createComplaint('snow-ice', { address: '123 Main St', locationType: 'Sidewalk' });
    assert.throws(() => updateComplaint(c.id!, { fields: { address: ['bad'] as unknown as string } }), /expected string, boolean, or null/);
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
});
