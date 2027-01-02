import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLocationType,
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

  it('strips trailing locale after comma and handles at/@ connectors', () => {
    assert.deepEqual(extractCrossStreets('Broadway and Prince St, SoHo'), {
      street1: 'Broadway',
      street2: 'Prince St',
    });
    assert.deepEqual(extractCrossStreets('at Broadway at 42nd Street, Manhattan'), {
      street1: 'Broadway',
      street2: '42nd Street',
    });
    assert.deepEqual(extractCrossStreets('Broadway @ 7th Ave, New York'), {
      street1: 'Broadway',
      street2: '7th Ave',
    });
    assert.deepEqual(extractCrossStreets('Manhattan, Broadway and Prince St, SoHo'), {
      street1: 'Manhattan, Broadway',
      street2: 'Prince St',
    });
  });

  it('returns null for empty, whitespace-only, or degenerate delimiter inputs', () => {
    assert.equal(extractCrossStreets(''), null);
    assert.equal(extractCrossStreets('     '), null);
    assert.equal(extractCrossStreets('Broadway and , SoHo'), null);
    assert.equal(extractCrossStreets('corner of  and Broadway'), null);
    assert.equal(extractCrossStreets('at  at 42nd Street'), null);
  });

  it('runs in linear time on long whitespace-padded non-matching inputs', () => {
    const crossInput = 'a' + ' '.repeat(1200) + 'b';
    const start = performance.now();
    const result = extractCrossStreets(crossInput);
    const elapsedMs = performance.now() - start;

    assert.equal(result, null);
    assert.ok(elapsedMs < 50, `Expected < 50 ms, took ${elapsedMs.toFixed(2)} ms`);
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
    assert.ok(logCalls.length >= 8, `expected debug log calls, got ${logCalls.length}`);
    assert.ok(logCalls.every((args) => args[0] === '[DEBUG]'));
    const joined = logCalls.map((args) => args.join(' ')).join('\n');
    assert.match(joined, /\[Geocoder\]/);
    assert.match(joined, /\[NYC GeoSearch\]/);
  });
});

const STANDARD_NYC_ADDRESSES = [
  '123 Broadway, SoHo',
  '200 Central Park South',
  '2 Columbus Circle',
  '31-10 Steinway St, Astoria',
  '100 Park Ave',
  '50 Bridge St, Brooklyn',
  '41-15 44th St',
  '37-12 90th St, Queens',
  '100 West 42nd St',
];

describe('detectLocationType', () => {
  it('classifies standard NYC street addresses, intersections, bridges, parks, and landmarks', () => {
    const cases: [string, ReturnType<typeof detectLocationType>][] = [
      ...STANDARD_NYC_ADDRESSES.map((addr): [string, ReturnType<typeof detectLocationType>] => [addr, 'street_address']),
      ['100 Park Ave and 42nd Street', 'intersection'],
      ['135th and Broadway', 'intersection'],
      ['Broadway & 7th Ave', 'intersection'],
      ['Brooklyn Bridge', 'bridge'],
      ['59th Street Bridge', 'bridge'],
      ['Central Park', 'park'],
      ['Columbus Circle', 'landmark'],
      ['Times Square', 'landmark'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(detectLocationType(input), expected, input);
    }
  });

  it('rejects numeric-only or symbol-only strings after house numbers and handles extra whitespace', () => {
    assert.equal(detectLocationType('123 456'), 'unknown');
    assert.equal(detectLocationType('123 !@#'), 'unknown');
    assert.equal(detectLocationType('   31-10    Steinway St, Astoria  '), 'street_address');
    assert.equal(detectLocationType('   '), 'unknown');
  });

  it('runs in linear time on long whitespace-padded non-matching inputs', () => {
    const detectInput = '1' + ' '.repeat(40000) + '!';
    const start = performance.now();
    const result = detectLocationType(detectInput);
    const elapsedMs = performance.now() - start;

    assert.equal(result, 'unknown');
    assert.ok(elapsedMs < 50, `Expected < 50 ms, took ${elapsedMs.toFixed(2)} ms`);
  });
});

describe('geocodeNYCLocation guarded landmark lookup', () => {
  it('queries NYC GeoSearch instead of returning landmark centers for standard addresses and qualified locations', async () => {
    delete process.env.GEO_OFFLINE;
    const queried: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      queried.push(String(url));
      return new Response(
        JSON.stringify({
          features: [{
            geometry: { coordinates: [-73.99, 40.75] },
            properties: { label: 'Exact GeoSearch Match, NY', layer: 'address', borough: 'Manhattan', confidence: 0.99 },
          }],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const inputs = [
      '123 Broadway, SoHo',
      '200 Central Park South',
      '2 Columbus Circle',
      '31-10 Steinway St, Astoria',
      'Broadway and Prince St, SoHo',
      'Broadway, SoHo',
    ];
    for (const input of inputs) {
      const res = await geocodeNYCLocation(input);
      assert.equal(res.success, true, input);
      assert.equal(res.location?.formattedAddress, 'Exact GeoSearch Match, NY', input);
      assert.equal(res.location?.latitude, 40.75, input);
      assert.equal(res.location?.longitude, -73.99, input);
    }
    assert.equal(queried.length, inputs.length);
  });

  it('succeeds offline with isStandardAddress: true and no landmark coords for all standard addresses', async () => {
    process.env.GEO_OFFLINE = '1';
    for (const addr of STANDARD_NYC_ADDRESSES) {
      const res = await geocodeNYCLocation(addr);
      assert.equal(res.success, true, addr);
      assert.equal(res.location?.isStandardAddress, true, addr);
      assert.equal(res.location?.locationType, 'street_address', addr);
      assert.equal(res.location?.latitude, undefined, addr);
      assert.equal(res.location?.longitude, undefined, addr);
    }
  });

  it('preserves instant NYC_LANDMARKS lookup for standalone landmarks, parks, bridges, transit hubs, and neighborhoods', async () => {
    delete process.env.GEO_OFFLINE;
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error('should not call fetch for known landmarks');
    }) as typeof fetch;

    const cases: [string, ReturnType<typeof detectLocationType>][] = [
      ['Central Park', 'park'],
      ['Brooklyn Bridge', 'bridge'],
      ['Times Square', 'landmark'],
      ['Columbus Circle', 'landmark'],
      ['Grand Central', 'landmark'],
      ['SoHo', 'landmark'],
      ['Astoria, Queens', 'landmark'],
    ];
    for (const [input, expectedType] of cases) {
      const res = await geocodeNYCLocation(input);
      assert.equal(res.success, true, input);
      assert.equal(res.location?.isStandardAddress, false, input);
      assert.equal(res.location?.locationType, expectedType, input);
      assert.equal(typeof res.location?.latitude, 'number', input);
      assert.equal(typeof res.location?.longitude, 'number', input);
    }
    assert.equal(fetchCalled, false);
  });

  it('does not truncate overlong inputs into false landmark matches and stays linear-time', async () => {
    process.env.GEO_OFFLINE = '1';

    const dotPaddedGarbage = 'Central Park' + '.'.repeat(500) + 'garbage';
    const res = await geocodeNYCLocation(dotPaddedGarbage);
    assert.equal(res.success, false);
    assert.equal(res.location?.latitude, undefined);

    const longDotPadded = 'Central Park' + '.'.repeat(50000) + 'garbage';
    const startDots = performance.now();
    const dotRes = await geocodeNYCLocation(longDotPadded);
    const dotElapsedMs = performance.now() - startDots;
    assert.equal(dotRes.success, false);
    assert.ok(dotElapsedMs < 50, `Expected < 50 ms, took ${dotElapsedMs.toFixed(2)} ms`);

    const longCross = 'a'.repeat(600) + ' and Broadway';
    assert.equal(detectLocationType(longCross), 'intersection');
    assert.deepEqual(extractCrossStreets(longCross), {
      street1: 'a'.repeat(600),
      street2: 'Broadway',
    });
  });
});
