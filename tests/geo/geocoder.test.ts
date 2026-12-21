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
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalGeoOffline === undefined) delete process.env.GEO_OFFLINE;
  else process.env.GEO_OFFLINE = originalGeoOffline;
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

  it('strips escape sequences from GeoSearch labels and logs, dropping blank-after-sanitize entries', async () => {
    const logged: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      globalThis.fetch = json({
        features: [
          { geometry: { coordinates: [-73.98, 40.75] }, properties: { label: '\x1b[31m   \x1b[0m' } },
          {
            geometry: { coordinates: [-73.9857, 40.7484] },
            properties: { label: '\x1b]8;;https://evil.example\x07350 5th Ave\x1b]8;;\x07\r', layer: 'address' },
          },
        ],
      });
      const res = await queryNYCGeoSearch('350\x1b[31m 5th Ave\x1b[0m');
      assert.equal(res.success, true);
      assert.equal(res.location?.formattedAddress, '350 5th Ave');
      assert.ok(logged.every((line) => !/[\x1b\r\x07]/.test(line)));
    } finally {
      console.log = origLog;
    }
  });

  it('returns failure without throwing when all GeoSearch or Autocomplete labels are blank after sanitization', async () => {
    const ansiOnly = {
      features: [
        { geometry: { coordinates: [-73.98, 40.75] }, properties: { label: '\x1b[31m   \x1b[0m' } },
      ],
    };
    globalThis.fetch = json(ansiOnly);
    const searchRes = await queryNYCGeoSearch('350 5th Ave');
    assert.equal(searchRes.success, false);
    assert.equal(searchRes.location, undefined);
    assert.equal(searchRes.error, 'No results found for this location');

    globalThis.fetch = json(ansiOnly);
    const autoRes = await queryNYCAutocomplete('350 5th');
    assert.equal(autoRes.success, false);
    assert.equal(autoRes.location, undefined);
    assert.equal(autoRes.error, 'No autocomplete results');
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
});
