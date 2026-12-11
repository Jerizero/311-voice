import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCrossStreets,
  geocodeNYCLocation,
  queryNYCAutocomplete,
  queryNYCGeoSearch,
} from '../../src/geo/nyc-geocoder.js';

const originalFetch = globalThis.fetch;
const originalGeoOffline = process.env.GEO_OFFLINE;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalGeoOffline === undefined) {
    delete process.env.GEO_OFFLINE;
  } else {
    process.env.GEO_OFFLINE = originalGeoOffline;
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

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

describe('queryNYCGeoSearch', () => {
  it('handles timeouts cleanly without throwing', async () => {
    globalThis.fetch = (async () => {
      throw new DOMException('timed out', 'TimeoutError');
    }) as typeof fetch;

    const result = await queryNYCGeoSearch('350 5th Ave');
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /timed out/i);
  });

  it('handles non-array features cleanly without throwing', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({ type: 'FeatureCollection', features: { bad: true } })) as typeof fetch;

    const result = await queryNYCGeoSearch('350 5th Ave');
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /features/i);
  });

  it('skips malformed features and returns valid siblings', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        type: 'FeatureCollection',
        features: [
          null,
          { geometry: { coordinates: [-73.9857] }, properties: { label: 'Missing lat' } },
          { geometry: { coordinates: [Number.NaN, 40.7484] }, properties: { label: 'NaN coord' } },
          { geometry: { coordinates: [-73.9857, 40.7484] }, properties: { label: '   ' } },
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-73.9857, 40.7484] },
            properties: {
              label: '350 5 Avenue, Manhattan, NY, USA',
              layer: 'address',
              borough: 'Manhattan',
              confidence: 0.95,
              source: 'pad',
            },
          },
        ],
      })) as typeof fetch;

    const result = await queryNYCGeoSearch('350 5th Ave');
    assert.equal(result.success, true);
    assert.ok(result.location);
    assert.equal(result.location.formattedAddress, '350 5 Avenue, Manhattan, NY, USA');
    assert.equal(result.location.latitude, 40.7484);
    assert.equal(result.location.longitude, -73.9857);
    assert.equal(result.location.borough, 'Manhattan');
    assert.deepEqual(result.alternatives, []);
  });
});

describe('queryNYCAutocomplete', () => {
  it('handles timeouts cleanly without throwing', async () => {
    globalThis.fetch = (async () => {
      throw new DOMException('timed out', 'TimeoutError');
    }) as typeof fetch;

    const result = await queryNYCAutocomplete('350 5th');
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /timed out/i);
  });

  it('handles non-array features cleanly without throwing', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({ features: null })) as typeof fetch;

    const result = await queryNYCAutocomplete('350 5th');
    assert.equal(result.success, false);
    assert.match(result.error ?? '', /features/i);
  });

  it('skips malformed features and returns valid autocomplete results', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        features: [
          { geometry: null, properties: { label: 'Broken geometry' } },
          { geometry: { coordinates: ['bad', 40.7] }, properties: { label: 'String coord' } },
          {
            geometry: { coordinates: [-73.99, 40.75] },
            properties: {
              label: '100 West 33rd Street, Manhattan, NY',
              layer: 'address',
              confidence: 0.88,
            },
          },
        ],
      })) as typeof fetch;

    const result = await queryNYCAutocomplete('100 W 33');
    assert.equal(result.success, true);
    assert.ok(result.location);
    assert.equal(result.location.formattedAddress, '100 West 33rd Street, Manhattan, NY');
    assert.equal(result.location.latitude, 40.75);
    assert.equal(result.location.longitude, -73.99);
  });
});

describe('geocodeNYCLocation fallback', () => {
  it('falls back to local pattern matching when GeoSearch times out', async () => {
    delete process.env.GEO_OFFLINE;
    globalThis.fetch = (async () => {
      throw new DOMException('timed out', 'TimeoutError');
    }) as typeof fetch;

    const result = await geocodeNYCLocation('123 Main Street');
    assert.equal(result.success, true);
    assert.ok(result.location);
    assert.equal(result.location.formattedAddress, '123 Main Street, New York, NY');
    assert.equal(result.location.latitude, undefined);
  });
});
