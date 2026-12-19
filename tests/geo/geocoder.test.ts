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

describe('detectLocationType', () => {
  it('classifies numbered park, place, square, circle, and hyphenated streets as street_address', () => {
    assert.equal(detectLocationType('100 Park Ave'), 'street_address');
    assert.equal(detectLocationType('  100 Park Ave'), 'street_address');
    assert.equal(detectLocationType('5 Park Place'), 'street_address');
    assert.equal(detectLocationType('37-12 90th Street'), 'street_address');
    assert.equal(detectLocationType('1 Washington Square N'), 'street_address');
    assert.equal(detectLocationType('2 Columbus Circle'), 'street_address');
    assert.equal(detectLocationType('123 Bridge Street'), 'street_address');
  });

  it('matches intersections before street-address and place checks without false positives on free-text "at"', () => {
    assert.equal(detectLocationType('100 Park Ave and 42nd Street'), 'intersection');
    assert.equal(detectLocationType('at 5th Ave at 42nd Street'), 'intersection');
    assert.equal(detectLocationType('at 135th at Broadway'), 'intersection');
    assert.equal(detectLocationType('corner of 5th and Main'), 'intersection');
    assert.equal(detectLocationType('intersection near Park Ave'), 'intersection');
    assert.equal(detectLocationType('issue reported at lobby at entrance'), 'unknown');
    assert.equal(detectLocationType('trash at Penn Station at entrance'), 'landmark');
  });

  it('classifies bridges, parks, and landmarks including numbered bridges, ordinal bridges, and stations', () => {
    assert.equal(detectLocationType('Brooklyn Bridge'), 'bridge');
    assert.equal(detectLocationType('100 Brooklyn Bridge'), 'bridge');
    assert.equal(detectLocationType('1 Manhattan Bridge'), 'bridge');
    assert.equal(detectLocationType('59th street bridge'), 'bridge');
    assert.equal(detectLocationType('Central Park'), 'park');
    assert.equal(detectLocationType('1 Washington Square Park'), 'park');
    assert.equal(detectLocationType('Penn Station'), 'landmark');
    assert.equal(detectLocationType('Times Square'), 'landmark');
    assert.equal(detectLocationType('Columbus Circle'), 'landmark');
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

  it('geocodeNYCLocation offline fallback recognizes numbered park, place, and hyphenated street addresses', async () => {
    process.env.GEO_OFFLINE = '1';
    for (const address of ['100 Park Ave', '5 Park Place', '37-12 90th Street']) {
      const res = await geocodeNYCLocation(address);
      assert.equal(res.success, true, address);
      assert.equal(res.location?.locationType, 'street_address', address);
      assert.equal(res.location?.isStandardAddress, true, address);
      assert.equal(res.location?.formattedAddress, `${address}, New York, NY`, address);
    }
  });
});
