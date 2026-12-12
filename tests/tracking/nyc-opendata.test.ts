import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findCandidates, getStatusByUniqueKey } from '../../src/tracking/nyc-opendata.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const json = (body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
const row = (overrides: Record<string, unknown> = {}) => ({
  unique_key: '200', created_date: '2026-01-01T12:00:00', complaint_type: 'Noise', status: 'Open',
  ...overrides,
});

describe('nyc-opendata', () => {
  it('fails cleanly on non-array error objects and timeouts', async () => {
    globalThis.fetch = json({ error: true, message: 'Query throttled' });
    await assert.rejects(
      () => findCandidates({ filedAfter: new Date('2026-01-01T00:00:00Z'), borough: 'MANHATTAN' }),
      /non-array/i
    );

    globalThis.fetch = (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as typeof fetch;
    await assert.rejects(() => getStatusByUniqueKey('12345678'), /NYC Open Data timed out/);
  });

  it('filters malformed rows and returns null for malformed single-row lookups', async () => {
    globalThis.fetch = json([
      null, 'not-an-object', row({ unique_key: '' }),
      { unique_key: '100', complaint_type: 'Noise', status: 'Open' }, row({ status: '   ' }),
      row({ unique_key: '200', status: 'In Progress', descriptor: 'Pothole', agency: 'DOT' }),
    ]);
    const results = await findCandidates({ filedAfter: new Date('2026-01-01T00:00:00Z') });
    assert.equal(results.length, 1);
    assert.equal(results[0].uniqueKey, '200');
    assert.equal(results[0].descriptor, 'Pothole');

    globalThis.fetch = json([{ unique_key: '999', status: 'Open' }]);
    assert.equal(await getStatusByUniqueKey('999'), null);
  });

  it('ignores non-numeric and out-of-range coordinates during distance sorting', async () => {
    globalThis.fetch = json([
      row({ unique_key: 'nan', latitude: 'not-a-number', longitude: '-73.9857' }),
      row({ unique_key: 'blank', latitude: '   ', longitude: '' }),
      row({ unique_key: 'oor', latitude: '95.0', longitude: '-73.9857' }),
      row({ unique_key: 'far', latitude: '40.7680', longitude: '-73.9819' }),
      row({ unique_key: 'near', latitude: '40.7581', longitude: '-73.9856' }),
    ]);
    const results = await findCandidates({
      latitude: 40.758, longitude: -73.9855, filedAfter: new Date('2026-01-01T00:00:00Z'),
    });
    assert.deepEqual(results.map((r) => r.uniqueKey), ['near', 'far']);
    assert.ok(results.every((r) => Number.isFinite(r.distanceMeters)));
  });
});
