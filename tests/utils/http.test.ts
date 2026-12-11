import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchJson } from '../../src/utils/http.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('fetchJson', () => {
  it('parses JSON, sends default headers and AbortSignal, and applies validator', async () => {
    let receivedUrl = '';
    let receivedInit: RequestInit | undefined;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      receivedUrl = String(input);
      receivedInit = init;
      return new Response(JSON.stringify({ ok: true, count: 3 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const result = await fetchJson('https://example.test/data', {
      headers: { 'X-Custom': '1' },
      validate: (data) => {
        const obj = data as { ok: boolean; count: number };
        return obj.count;
      },
    });

    assert.equal(result, 3);
    assert.equal(receivedUrl, 'https://example.test/data');
    assert.ok(receivedInit?.signal instanceof AbortSignal);
    assert.deepEqual(receivedInit?.headers, {
      Accept: 'application/json',
      'X-Custom': '1',
    });
  });

  it('normalizes TimeoutError into a clear timeout message', async () => {
    globalThis.fetch = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;

    await assert.rejects(
      () =>
        fetchJson('https://example.test/slow', {
          timeoutMs: 2500,
          label: 'NYC Open Data',
          validate: (data) => data,
        }),
      /NYC Open Data timed out after 2500ms/
    );
  });

  it('normalizes AbortError into a clear timeout message', async () => {
    globalThis.fetch = (async () => {
      throw new DOMException('The operation was aborted', 'AbortError');
    }) as typeof fetch;

    await assert.rejects(
      () =>
        fetchJson('https://example.test/aborted', {
          timeoutMs: 1200,
          label: 'NYC GeoSearch',
          validate: (data) => data,
        }),
      /NYC GeoSearch timed out after 1200ms/
    );
  });

  it('throws on non-2xx HTTP status codes', async () => {
    globalThis.fetch = (async () => {
      return new Response('Service Unavailable', {
        status: 503,
        statusText: 'Service Unavailable',
      });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        fetchJson('https://example.test/down', {
          label: 'NYC Open Data',
          validate: (data) => data,
        }),
      /NYC Open Data error: 503 Service Unavailable/
    );
  });

  it('throws a clear error on invalid JSON bodies', async () => {
    globalThis.fetch = (async () => {
      return new Response('<html>not json</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        fetchJson('https://example.test/bad-json', {
          label: 'NYC GeoSearch',
          validate: (data) => data,
        }),
      /NYC GeoSearch returned invalid JSON/
    );
  });

  it('propagates validator rejection cleanly', async () => {
    globalThis.fetch = (async () => {
      return new Response(JSON.stringify({ unexpected: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        fetchJson('https://example.test/invalid-shape', {
          label: 'Test API',
          validate: () => {
            throw new Error('Expected array payload');
          },
        }),
      /^Error: Expected array payload$/
    );
  });
});
