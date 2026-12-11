import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findCandidates, getStatusByUniqueKey } from '../../src/tracking/nyc-opendata.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('nyc-opendata', () => {
  it('fails cleanly when Socrata returns a non-array error object', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({ error: true, message: 'Query throttled' })) as typeof fetch;

    await assert.rejects(
      () =>
        findCandidates({
          filedAfter: new Date('2026-01-01T00:00:00Z'),
          borough: 'MANHATTAN',
        }),
      /non-array/i
    );
  });

  it('fails cleanly with a timeout message when NYC Open Data stalls', async () => {
    globalThis.fetch = (async () => {
      throw new DOMException('timed out', 'TimeoutError');
    }) as typeof fetch;

    await assert.rejects(
      () => getStatusByUniqueKey('12345678'),
      /NYC Open Data timed out/
    );
  });

  it('filters out malformed rows while preserving valid rows', async () => {
    globalThis.fetch = (async () =>
      jsonResponse([
        null,
        'not-an-object',
        { unique_key: '', created_date: '2026-01-01T10:00:00', complaint_type: 'Noise', status: 'Open' },
        { unique_key: '100', complaint_type: 'Noise', status: 'Open' }, // missing created_date
        { unique_key: '101', created_date: '2026-01-01T10:00:00', status: 'Open' }, // missing complaint_type
        { unique_key: '102', created_date: '2026-01-01T10:00:00', complaint_type: 'Noise', status: '   ' }, // blank status
        {
          unique_key: '200',
          created_date: '2026-01-01T12:00:00',
          complaint_type: 'Street Condition',
          status: 'In Progress',
          descriptor: 'Pothole',
          agency: 'DOT',
        },
      ])) as typeof fetch;

    const results = await findCandidates({
      filedAfter: new Date('2026-01-01T00:00:00Z'),
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].uniqueKey, '200');
    assert.equal(results[0].status, 'In Progress');
    assert.equal(results[0].descriptor, 'Pothole');
  });

  it('ignores non-numeric and out-of-range coordinates so NaN never corrupts distance sorting', async () => {
    globalThis.fetch = (async () =>
      jsonResponse([
        {
          unique_key: 'bad-nan',
          created_date: '2026-01-01T12:00:00',
          complaint_type: 'Noise',
          status: 'Open',
          latitude: 'not-a-number',
          longitude: '-73.9857',
        },
        {
          unique_key: 'bad-empty',
          created_date: '2026-01-01T12:01:00',
          complaint_type: 'Noise',
          status: 'Open',
          latitude: '   ',
          longitude: '',
        },
        {
          unique_key: 'bad-range',
          created_date: '2026-01-01T12:02:00',
          complaint_type: 'Noise',
          status: 'Open',
          latitude: '95.0',
          longitude: '-73.9857',
        },
        {
          unique_key: 'far',
          created_date: '2026-01-01T12:03:00',
          complaint_type: 'Noise',
          status: 'Open',
          latitude: '40.7680',
          longitude: '-73.9819',
        },
        {
          unique_key: 'near',
          created_date: '2026-01-01T12:04:00',
          complaint_type: 'Noise',
          status: 'Open',
          latitude: '40.7581',
          longitude: '-73.9856',
        },
      ])) as typeof fetch;

    const results = await findCandidates({
      latitude: 40.758,
      longitude: -73.9855,
      filedAfter: new Date('2026-01-01T00:00:00Z'),
    });

    assert.equal(results.length, 2);
    assert.equal(results[0].uniqueKey, 'near');
    assert.equal(results[1].uniqueKey, 'far');
    for (const r of results) {
      assert.ok(Number.isFinite(r.distanceMeters));
      assert.ok(Number.isFinite(r.latitude));
      assert.ok(Number.isFinite(r.longitude));
    }
  });

  it('returns null from getStatusByUniqueKey when rows are malformed or empty', async () => {
    globalThis.fetch = (async () =>
      jsonResponse([{ unique_key: '999', status: 'Open' }])) as typeof fetch;

    const result = await getStatusByUniqueKey('999');
    assert.equal(result, null);
  });
});
