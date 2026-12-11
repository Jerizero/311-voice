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

  it('normalizes and includes valid NYC boroughs in $where', async () => {
    const { calls } = stubFetch([]);

    await findCandidates({
      borough: '  manhattan ',
      filedAfter,
    });
    await findCandidates({
      borough: 'Staten Island',
      filedAfter,
    });

    assert.equal(calls.length, 2);
    assert.equal(
      calls[0].searchParams.get('$where'),
      "created_date between '2026-03-01T12:00:00' and '2026-03-04T12:00:00' and borough='MANHATTAN'"
    );
    assert.equal(
      calls[1].searchParams.get('$where'),
      "created_date between '2026-03-01T12:00:00' and '2026-03-04T12:00:00' and borough='STATEN ISLAND'"
    );
  });

  it('omits borough filter when borough contains a single-quote injection payload', async () => {
    const { calls } = stubFetch([]);

    await findCandidates({
      borough: "MANHATTAN' or '1'='1",
      filedAfter,
    });

    assert.equal(calls.length, 1);
    const where = calls[0].searchParams.get('$where') ?? '';
    assert.ok(!where.includes('borough='), `expected no borough clause, got: ${where}`);
    assert.ok(!where.includes("or '1'='1"), `expected injection payload to be excluded, got: ${where}`);
    assert.match(where, /^created_date between '2026-03-01T12:00:00' and '2026-03-04T12:00:00'$/);
  });

  it('omits borough filter for unknown or blank boroughs while keeping date and cross-street filters', async () => {
    const { calls } = stubFetch([]);

    await findCandidates({
      borough: 'NEW JERSEY',
      crossStreets: { street1: 'Broadway', street2: '42nd St' },
      filedAfter,
    });
    await findCandidates({
      borough: '   ',
      filedAfter,
    });

    assert.equal(calls.length, 2);
    const firstWhere = calls[0].searchParams.get('$where') ?? '';
    assert.ok(!firstWhere.includes('borough='), `expected no borough clause, got: ${firstWhere}`);
    assert.ok(firstWhere.includes("'%BROADWAY%'"), `expected cross-street clause, got: ${firstWhere}`);

    const secondWhere = calls[1].searchParams.get('$where') ?? '';
    assert.ok(!secondWhere.includes('borough='), `expected no borough clause, got: ${secondWhere}`);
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
