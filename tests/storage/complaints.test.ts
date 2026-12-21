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

  it('ignores prototype-polluting keys and normalizes newlines in stored fields', () => {
    const parsed = JSON.parse('{"__proto__":"x","constructor":"y","prototype":"z","address":"1 Main St\\nBrooklyn, NY"}');
    const c = createComplaint('snow-ice', parsed);
    assert.deepEqual(c.fields, { address: '1 Main St Brooklyn, NY' });

    const updated = updateComplaint(c.id!, {
      fields: JSON.parse('{"__proto__":null,"address":"2 Main St\\tQueens, NY"}'),
    });
    assert.ok(updated);
    assert.deepEqual(updated.fields, { address: '2 Main St Queens, NY' });
  });

  it('allows null updates for nullable string columns without throwing', () => {
    const c = createComplaint('snow-ice', { address: '1 Main St' });
    const populated = updateComplaint(c.id!, {
      confirmationNumber: '\x1b[31mC1-1-123\x1b[0m',
      borough: '\x1b[32mBROOKLYN\x1b[0m',
      nycUniqueKey: '\x1b[33m99999\x1b[0m',
      nycStatus: '\x1b[34mOpen\x1b[0m',
    });
    assert.ok(populated);
    assert.equal(populated.confirmationNumber, 'C1-1-123');
    assert.equal(populated.borough, 'BROOKLYN');
    assert.equal(populated.nycUniqueKey, '99999');
    assert.equal(populated.nycStatus, 'Open');

    const cleared = updateComplaint(c.id!, {
      confirmationNumber: null,
      borough: null,
      nycUniqueKey: null,
      nycStatus: null,
    } as unknown as Parameters<typeof updateComplaint>[1]);
    assert.ok(cleared);
    assert.equal(cleared.confirmationNumber, null);
    assert.equal(cleared.borough, null);
    assert.equal(cleared.nycUniqueKey, null);
    assert.equal(cleared.nycStatus, null);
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
