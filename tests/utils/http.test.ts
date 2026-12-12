import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchJson } from '../../src/utils/http.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe('fetchJson', () => {
  it('parses JSON, sends default headers and AbortSignal, and applies validator', async () => {
    let receivedInit: RequestInit | undefined;
    globalThis.fetch = (async (_input, init) => {
      receivedInit = init;
      return new Response(JSON.stringify({ count: 3 }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchJson('https://example.test/data', {
      headers: { 'X-Custom': '1' },
      validate: (d) => (d as { count: number }).count,
    });
    assert.equal(result, 3);
    assert.ok(receivedInit?.signal instanceof AbortSignal);
    assert.deepEqual(receivedInit?.headers, { Accept: 'application/json', 'X-Custom': '1' });
  });

  for (const name of ['TimeoutError', 'AbortError'] as const) {
    it(`normalizes ${name} into a clear timeout message`, async () => {
      globalThis.fetch = (async () => { throw new DOMException('aborted', name); }) as typeof fetch;
      await assert.rejects(
        () => fetchJson('https://example.test/slow', { timeoutMs: 1200, label: 'NYC API', validate: (d) => d }),
        /NYC API timed out after 1200ms/
      );
    });
  }

  it('handles non-2xx responses, invalid JSON, and validator rejections', async () => {
    globalThis.fetch = (async () => new Response('down', { status: 503, statusText: 'Service Unavailable' })) as typeof fetch;
    await assert.rejects(
      () => fetchJson('https://example.test/down', { label: 'NYC Open Data', validate: (d) => d }),
      /NYC Open Data error: 503 Service Unavailable/
    );

    globalThis.fetch = (async () => new Response('<html>bad</html>', { status: 200 })) as typeof fetch;
    await assert.rejects(
      () => fetchJson('https://example.test/bad', { label: 'NYC GeoSearch', validate: (d) => d }),
      /NYC GeoSearch returned invalid JSON/
    );

    globalThis.fetch = (async () => new Response(JSON.stringify({ bad: true }), { status: 200 })) as typeof fetch;
    await assert.rejects(
      () => fetchJson('https://example.test/shape', { validate: () => { throw new Error('Expected array'); } }),
      /^Error: Expected array$/
    );
  });
});
