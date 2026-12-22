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

  it('queryNYCGeoSearch maps The Bronx and enforces exact case-sensitive Title Case borough matching', async () => {
    globalThis.fetch = json({
      features: [
        { geometry: { coordinates: [-73.8648, 40.8448] }, properties: { label: '1 Grand Concourse, Bronx, NY', layer: 'address', borough: 'The Bronx', confidence: 0.9 } },
        { geometry: { coordinates: [-73.9857, 40.7484] }, properties: { label: '100 Main St, NY', layer: 'address', borough: 'manhattan' } },
        { geometry: { coordinates: [-73.9857, 40.7484] }, properties: { label: '200 Main St, NY', layer: 'address', borough: ' Manhattan ' } },
        { geometry: { coordinates: [-73.9857, 40.7484] }, properties: { label: '300 Main St, NY', layer: 'address', borough: 'THE BRONX' } },
        { geometry: { coordinates: [-73.9857, 40.7484] }, properties: { label: '400 Main St, NY', layer: 'address', borough: 'toString' } },
      ],
    });

    const res = await queryNYCGeoSearch('Grand Concourse');
    assert.equal(res.success, true);
    assert.equal(res.location?.borough, 'Bronx');
    assert.equal(res.location?.confidence, 0.9);
    assert.equal(res.alternatives?.length, 4);
    for (const alt of res.alternatives ?? []) {
      assert.equal(alt.borough, undefined);
      assert.equal(alt.confidence, 0.5);
    }
  });

  it('preserves distinct empty-result and unknown-error strings between search and autocomplete', async () => {
    globalThis.fetch = json({ features: [] });
    const emptySearch = await queryNYCGeoSearch('nowhere');
    assert.equal(emptySearch.success, false);
    assert.equal(emptySearch.error, 'No results found for this location');

    const emptyAuto = await queryNYCAutocomplete('nowhere');
    assert.equal(emptyAuto.success, false);
    assert.equal(emptyAuto.error, 'No autocomplete results');

    globalThis.fetch = (async () => { throw 'non-error failure'; }) as typeof fetch;
    const errSearch = await queryNYCGeoSearch('nowhere');
    assert.equal(errSearch.success, false);
    assert.equal(errSearch.error, 'NYC GeoSearch API error: Unknown error');

    const errAuto = await queryNYCAutocomplete('nowhere');
    assert.equal(errAuto.success, false);
    assert.equal(errAuto.error, 'Autocomplete error: Unknown');
  });

  it('preserves search vs autocomplete layer mapping, context, and borough differences', async () => {
    const features = [
      { geometry: { coordinates: [-73.99, 40.75] }, properties: { label: 'Venue Match', layer: 'venue', source: 'pad', borough: 'Queens', confidence: Number.NaN } },
      { geometry: { coordinates: [-73.98, 40.76] }, properties: { label: 'Street Match', layer: 'street', borough: 'Brooklyn', confidence: 0.8 } },
      { geometry: { coordinates: [-73.97, 40.77] }, properties: { label: 'Intersection Match', layer: 'intersection', borough: 'Staten Island' } },
      { geometry: { coordinates: [-73.96, 40.78] }, properties: { label: 'Address Match', layer: 'address', borough: 'Manhattan', confidence: 0.95 } },
    ];

    globalThis.fetch = json({ features });
    const searchRes = await queryNYCGeoSearch('test query');
    assert.equal(searchRes.success, true);
    assert.equal(searchRes.location?.locationType, 'street_address');
    assert.equal(searchRes.location?.isStandardAddress, true);
    assert.equal(searchRes.location?.borough, 'Queens');
    assert.equal(searchRes.location?.confidence, 0.5);
    assert.equal(searchRes.location?.context, 'Source: pad, Layer: venue');
    assert.equal(searchRes.alternatives?.[0].locationType, 'street_address');
    assert.equal(searchRes.alternatives?.[0].isStandardAddress, true);
    assert.equal(searchRes.alternatives?.[1].locationType, 'intersection');
    assert.equal(searchRes.alternatives?.[1].isStandardAddress, false);
    assert.equal(searchRes.alternatives?.[2].locationType, 'street_address');
    assert.equal(searchRes.alternatives?.[2].isStandardAddress, true);

    globalThis.fetch = json({ features });
    const autoRes = await queryNYCAutocomplete('test query');
    assert.equal(autoRes.success, true);
    assert.equal(autoRes.location?.locationType, 'unknown');
    assert.equal(autoRes.location?.isStandardAddress, false);
    assert.equal(autoRes.location?.confidence, 0.5);
    assert.equal('borough' in (autoRes.location ?? {}), false);
    assert.equal('context' in (autoRes.location ?? {}), false);
    assert.equal(autoRes.alternatives?.[0].locationType, 'unknown');
    assert.equal(autoRes.alternatives?.[0].isStandardAddress, false);
    assert.equal(autoRes.alternatives?.[1].locationType, 'unknown');
    assert.equal(autoRes.alternatives?.[2].locationType, 'street_address');
    assert.equal(autoRes.alternatives?.[2].isStandardAddress, true);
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
