import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeSoqlString,
  findCandidates,
  getStatusByUniqueKey,
} from '../../src/tracking/nyc-opendata.js';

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
