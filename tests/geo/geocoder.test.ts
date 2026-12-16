import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateMapClickPosition,
  extractCrossStreets,
  geocodeNYCLocation,
  queryNYCAutocomplete,
  queryNYCGeoSearch,
} from '../../src/geo/nyc-geocoder.js';

const originalFetch = globalThis.fetch;
const originalGeoOffline = process.env.GEO_OFFLINE;
const originalLogLevel = process.env.LOG_LEVEL;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalGeoOffline === undefined) delete process.env.GEO_OFFLINE;
  else process.env.GEO_OFFLINE = originalGeoOffline;
  if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = originalLogLevel;
});

const json = (body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;

describe('extractCrossStreets', () => {
  it('extracts X and Y pattern', () => {
    const result = extractCrossStreets('135th and Broadway');
    assert.ok(result);
    assert.equal(result.street1, '135th');
    assert.equal(result.street2, 'Broadway');
  });

  it('extracts corner of X and Y', () => {
    const result = extractCrossStreets('corner of 5th Avenue and 42nd Street');
    assert.ok(result);
    assert.equal(result.street1, '5th Avenue');
    assert.equal(result.street2, '42nd Street');
  });

  it('extracts X & Y pattern', () => {
    const result = extractCrossStreets('Broadway & 7th Ave');
    assert.ok(result);
    assert.equal(result.street1, 'Broadway');
    assert.equal(result.street2, '7th Ave');
  });

  it('returns null for non-intersection', () => {
    assert.equal(extractCrossStreets('123 Main Street'), null);
  });
});

describe('NYC GeoSearch & Autocomplete runtime guards', () => {
  for (const [name, fn] of [
    ['queryNYCGeoSearch', queryNYCGeoSearch],
    ['queryNYCAutocomplete', queryNYCAutocomplete],
  ] as const) {
    it(`${name} handles timeouts, non-array features, and malformed entries`, async () => {
      globalThis.fetch = (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as typeof fetch;
      const timedOut = await fn('350 5th Ave');
      assert.equal(timedOut.success, false);
      assert.match(timedOut.error ?? '', /timed out/i);

      globalThis.fetch = json({ features: null });
      const badShape = await fn('350 5th Ave');
      assert.equal(badShape.success, false);
      assert.match(badShape.error ?? '', /features/i);

      globalThis.fetch = json({
        features: [
          null,
          { geometry: { coordinates: [-73.9857] }, properties: { label: 'Short' } },
          { geometry: { coordinates: ['bad', 40.7484] }, properties: { label: 'Bad' } },
          { geometry: { coordinates: [-73.9857, 40.7484] }, properties: { label: '   ' } },
          { geometry: { coordinates: [-73.9857, 40.7484] }, properties: { label: '350 5 Avenue, Manhattan, NY', layer: 'address', borough: 'Manhattan', confidence: 0.95 } },
        ],
      });
      const res = await fn('350 5th Ave');
      assert.equal(res.success, true);
      assert.equal(res.location?.formattedAddress, '350 5 Avenue, Manhattan, NY');
      assert.equal(res.location?.latitude, 40.7484);
      assert.deepEqual(res.alternatives, []);
    });
  }

  it('geocodeNYCLocation falls back to local pattern matching on timeout', async () => {
    delete process.env.GEO_OFFLINE;
    globalThis.fetch = (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as typeof fetch;
    const res = await geocodeNYCLocation('123 Main Street');
    assert.equal(res.success, true);
    assert.equal(res.location?.formattedAddress, '123 Main Street, New York, NY');
    assert.equal(res.location?.latitude, undefined);
  });
});

describe('geocoder debug log gating', () => {
  async function runGeocoderFlows() {
    delete process.env.GEO_OFFLINE;
    await geocodeNYCLocation('Central Park');

    globalThis.fetch = json({
      features: [
        { geometry: { coordinates: [-73.9857, 40.7484] }, properties: { label: '350 5 Avenue, Manhattan, NY', layer: 'address', borough: 'Manhattan', confidence: 0.95 } },
      ],
    });
    await queryNYCGeoSearch('350 5th Ave');
    await queryNYCAutocomplete('350 5th');

    globalThis.fetch = json({ features: [] });
    await queryNYCGeoSearch('No Match Place');

    globalThis.fetch = (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as typeof fetch;
    await geocodeNYCLocation('5th Ave and 42nd St');

    calculateMapClickPosition(40.7484, -73.9857, 40.7484, -73.9857, { width: 800, height: 600 }, 14);
    calculateMapClickPosition(41.5, -73.9857, 40.7484, -73.9857, { width: 800, height: 600 }, 14);
  }

  it('emits zero console.log or console.error calls under default LOG_LEVEL', async () => {
    delete process.env.LOG_LEVEL;
    const logCalls: unknown[][] = [];
    const errorCalls: unknown[][] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args: unknown[]) => { logCalls.push(args); };
    console.error = (...args: unknown[]) => { errorCalls.push(args); };
    try {
      await runGeocoderFlows();
    } finally {
      console.log = origLog;
      console.error = origError;
    }

    assert.deepEqual(logCalls, []);
    assert.deepEqual(errorCalls, []);
  });

  it('emits [DEBUG] traces via logger.debug when LOG_LEVEL=debug', async () => {
    process.env.LOG_LEVEL = 'debug';
    const logCalls: unknown[][] = [];
    const errorCalls: unknown[][] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args: unknown[]) => { logCalls.push(args); };
    console.error = (...args: unknown[]) => { errorCalls.push(args); };
    try {
      await runGeocoderFlows();
    } finally {
      console.log = origLog;
      console.error = origError;
    }

    assert.equal(errorCalls.length, 0);
    assert.ok(logCalls.length >= 10, `expected debug log calls, got ${logCalls.length}`);
    assert.ok(logCalls.every((args) => args[0] === '[DEBUG]'));
    const joined = logCalls.map((args) => args.join(' ')).join('\n');
    assert.match(joined, /\[Geocoder\]/);
    assert.match(joined, /\[MapCalc\]/);
    assert.match(joined, /\[NYC GeoSearch\]/);
  });
});
