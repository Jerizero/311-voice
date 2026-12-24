import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeSoqlString,
  findCandidates,
  getStatusByUniqueKey,
  getStatusesByUniqueKeys,
} from '../../src/tracking/nyc-opendata.js';
import { getAllTemplates } from '../../src/complaints/templates/index.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(rows: unknown[] = []): { calls: URL[] } {
  const calls: URL[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(new URL(urlStr));
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls };
}

const json = (body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;
const row = (overrides: Record<string, unknown> = {}) => ({
  unique_key: '200', created_date: '2026-01-01T12:00:00', complaint_type: 'Noise', status: 'Open',
  ...overrides,
});

describe('escapeSoqlString', () => {
  it('doubles single quotes in SoQL string literals', () => {
    assert.equal(escapeSoqlString("O'Connor"), "O''Connor");
    assert.equal(escapeSoqlString("a' or '1'='1"), "a'' or ''1''=''1");
  });

  it('leaves strings without single quotes unchanged', () => {
    assert.equal(escapeSoqlString('MANHATTAN'), 'MANHATTAN');
    assert.equal(escapeSoqlString('12345678'), '12345678');
  });
});

describe('findCandidates', () => {
  const filedAfter = new Date('2026-03-01T12:00:00.000Z');

  it('normalizes and includes valid NYC boroughs and common aliases in $where', async () => {
    const { calls } = stubFetch([]);

    await findCandidates({
      borough: '  manhattan ',
      filedAfter,
    });
    await findCandidates({
      borough: 'Staten Island',
      filedAfter,
    });
    await findCandidates({
      borough: 'The Bronx',
      filedAfter,
    });

    assert.equal(calls.length, 3);
    assert.equal(
      calls[0].searchParams.get('$where'),
      "created_date between '2026-03-01T12:00:00' and '2026-03-04T12:00:00' and borough='MANHATTAN'"
    );
    assert.equal(
      calls[1].searchParams.get('$where'),
      "created_date between '2026-03-01T12:00:00' and '2026-03-04T12:00:00' and borough='STATEN ISLAND'"
    );
    assert.equal(
      calls[2].searchParams.get('$where'),
      "created_date between '2026-03-01T12:00:00' and '2026-03-04T12:00:00' and borough='BRONX'"
    );
  });

  it('returns empty array without calling fetch when borough contains a single-quote injection payload', async () => {
    const { calls } = stubFetch([]);

    const result = await findCandidates({
      borough: "MANHATTAN' or '1'='1",
      filedAfter,
    });

    assert.deepEqual(result, []);
    assert.equal(calls.length, 0);
  });

  it('returns empty array without calling fetch for unrecognized non-blank boroughs', async () => {
    const { calls } = stubFetch([]);

    for (const borough of ['NEW JERSEY', 'Brookyln', 'New York', 'Staten Is.']) {
      const result = await findCandidates({
        borough,
        crossStreets: { street1: 'Broadway', street2: '42nd St' },
        filedAfter,
      });
      assert.deepEqual(result, []);
    }

    assert.equal(calls.length, 0);
  });

  it('omits borough filter only when borough is missing or blank while keeping date and cross-street filters', async () => {
    const { calls } = stubFetch([]);

    await findCandidates({
      crossStreets: { street1: 'Broadway', street2: '42nd St' },
      filedAfter,
    });
    await findCandidates({
      borough: '',
      crossStreets: { street1: 'Broadway', street2: '42nd St' },
      filedAfter,
    });
    await findCandidates({
      borough: '   ',
      filedAfter,
    });

    assert.equal(calls.length, 3);
    for (const call of calls) {
      const where = call.searchParams.get('$where') ?? '';
      assert.ok(!where.includes('borough='), `expected no borough clause, got: ${where}`);
    }
    assert.ok(
      (calls[0].searchParams.get('$where') ?? '').includes("'%BROADWAY%'"),
      'expected cross-street clause when borough is omitted'
    );
    assert.ok(
      (calls[1].searchParams.get('$where') ?? '').includes("'%BROADWAY%'"),
      'expected cross-street clause when borough is empty'
    );
  });

  it('sanitizes single quotes in cross-street names so they cannot inject SoQL', async () => {
    const { calls } = stubFetch([]);

    await findCandidates({
      borough: 'Brooklyn',
      crossStreets: {
        street1: "St. John's Pl",
        street2: "O'Connor Ave",
      },
      filedAfter,
    });
    await findCandidates({
      borough: 'Manhattan',
      crossStreets: {
        street1: "Broadway' or '1'='1",
        street2: "42nd' or 'x'='x",
      },
      filedAfter,
    });

    assert.equal(calls.length, 2);

    const firstWhere = calls[0].searchParams.get('$where') ?? '';
    assert.ok(firstWhere.includes("borough='BROOKLYN'"), `expected borough clause, got: ${firstWhere}`);
    assert.ok(firstWhere.includes("'%JOHN%'"), `expected sanitized street1 token, got: ${firstWhere}`);
    assert.ok(firstWhere.includes("'%CONNOR%'"), `expected sanitized street2 token, got: ${firstWhere}`);

    const secondWhere = calls[1].searchParams.get('$where') ?? '';
    assert.ok(!secondWhere.includes("or '1'='1"), `expected injection payload to be stripped, got: ${secondWhere}`);
    assert.ok(!secondWhere.includes("or 'x'='x"), `expected injection payload to be stripped, got: ${secondWhere}`);
    assert.ok(secondWhere.includes("'%42%'"), `expected sanitized numeric token, got: ${secondWhere}`);
  });

  it('emits spatial bounding-box and escaped complaint_type clauses when provided and omits them when absent', async () => {
    const { calls } = stubFetch([]);

    // Coordinate + complaintTypes query (default 500m radius + single-quote escaping)
    await findCandidates({
      latitude: 40.758,
      longitude: -73.9855,
      borough: 'MANHATTAN',
      complaintTypes: ['HEAT/HOT WATER', "O'Brien's Test"],
      filedAfter,
    });
    // Custom radiusMeters
    await findCandidates({
      latitude: 40.758,
      longitude: -73.9855,
      radiusMeters: 1000,
      complaintTypes: [],
      filedAfter,
    });
    // No coordinates and no complaintTypes
    await findCandidates({
      borough: 'BROOKLYN',
      filedAfter,
    });

    assert.equal(calls.length, 3);
    const w0 = calls[0].searchParams.get('$where') ?? '';
    assert.match(w0, /latitude between 40\.753508 and 40\.762492 and longitude between -73\.991430 and -73\.979570/);
    assert.ok(w0.includes("complaint_type in ('HEAT/HOT WATER', 'O''Brien''s Test')"), `got: ${w0}`);

    const w1 = calls[1].searchParams.get('$where') ?? '';
    assert.match(w1, /latitude between 40\.749017 and 40\.766983 and longitude between -73\.997359 and -73\.973641/);
    assert.ok(!w1.includes('complaint_type in'), `expected no complaint_type clause for empty array, got: ${w1}`);

    const w2 = calls[2].searchParams.get('$where') ?? '';
    assert.ok(!w2.includes('latitude between'), `expected no bbox when coords omitted, got: ${w2}`);
    assert.ok(!w2.includes('complaint_type in'), `expected no complaint_type when omitted, got: ${w2}`);
  });

  it('all 10 complaint templates declare non-empty openDataComplaintTypes arrays', () => {
    const templates = getAllTemplates();
    assert.equal(templates.length, 10);
    for (const template of templates) {
      assert.ok(
        Array.isArray(template.openDataComplaintTypes) && template.openDataComplaintTypes.length > 0,
        `expected non-empty openDataComplaintTypes on ${template.type}`
      );
      assert.ok(template.openDataComplaintTypes.every((t) => typeof t === 'string' && t.trim().length > 0));
    }
  });
});

describe('getStatusByUniqueKey', () => {
  it('trims and queries valid numeric unique keys', async () => {
    const { calls } = stubFetch([
      {
        unique_key: '61234567',
        created_date: '2026-03-01T12:00:00.000',
        complaint_type: 'Noise - Residential',
        status: 'Open',
      },
    ]);

    const result = await getStatusByUniqueKey('  61234567  ');

    assert.equal(calls.length, 1);
    assert.equal(calls[0].searchParams.get('$where'), "unique_key='61234567'");
    assert.ok(result);
    assert.equal(result.uniqueKey, '61234567');
    assert.equal(result.status, 'Open');
  });

  it('returns null without calling fetch for single-quote injection payloads', async () => {
    const { calls } = stubFetch([]);

    const result = await getStatusByUniqueKey("123' or '1'='1");

    assert.equal(result, null);
    assert.equal(calls.length, 0);
  });

  it('returns null without calling fetch for empty, whitespace, or non-numeric keys', async () => {
    const { calls } = stubFetch([]);

    assert.equal(await getStatusByUniqueKey(''), null);
    assert.equal(await getStatusByUniqueKey('   '), null);
    assert.equal(await getStatusByUniqueKey('311-12345678'), null);
    assert.equal(await getStatusByUniqueKey('abc123'), null);
    assert.equal(calls.length, 0);
  });
});

describe('getStatusesByUniqueKeys', () => {
  it('validates, deduplicates, chunks at 50 keys with matching $limit, and bounds concurrency', async () => {
    const keys = Array.from({ length: 120 }, (_, i) => String(100000 + i));
    const input = ['', '   ', "123' or '1'='1", 'abc', ` ${keys[0]} `, ...keys, keys[5]];
    const calls: URL[] = [];
    let inFlight = 0;
    let maxConcurrent = 0;

    globalThis.fetch = (async (req: string | URL | Request) => {
      const url = new URL(typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url);
      calls.push(url);
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      const where = url.searchParams.get('$where') ?? '';
      const matched = [...where.matchAll(/'(\d+)'/g)].map((m) => row({ unique_key: m[1], status: 'In Progress' }));
      return new Response(JSON.stringify(matched), { status: 200 });
    }) as typeof fetch;

    const result = await getStatusesByUniqueKeys(input, 2);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => c.searchParams.get('$limit')), ['50', '50', '20']);
    assert.ok(calls.every((c) => (c.searchParams.get('$where') ?? '').startsWith('unique_key in (')));
    assert.equal(maxConcurrent, 2);
    assert.equal(result.size, 120);
    assert.equal(result.get('100000')?.status, 'In Progress');
    assert.equal(result.get('100119')?.status, 'In Progress');
  });

  it('returns an empty map without calling fetch when no valid keys are provided', async () => {
    const { calls } = stubFetch([]);
    const result = await getStatusesByUniqueKeys(['', '  ', '311-12345678', "1' or '1'='1"]);
    assert.equal(result.size, 0);
    assert.equal(calls.length, 0);
  });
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
