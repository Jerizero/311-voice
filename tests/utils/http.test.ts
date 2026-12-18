import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MAX_RESPONSE_BYTES, fetchJson } from '../../src/utils/http.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe('fetchJson', () => {
  it('parses JSON, sends default headers, redirect error mode, and AbortSignal, and applies validator', async () => {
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
    assert.equal(receivedInit?.redirect, 'error');
    assert.deepEqual(receivedInit?.headers, { Accept: 'application/json', 'X-Custom': '1' });
    assert.equal(DEFAULT_MAX_RESPONSE_BYTES, 5 * 1024 * 1024);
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

  for (const name of ['TimeoutError', 'AbortError'] as const) {
    it(`normalizes ${name} thrown while reading the response body`, async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          throw new DOMException('aborted mid-body', name);
        },
      });
      globalThis.fetch = (async () => new Response(stream, { status: 200 })) as typeof fetch;
      await assert.rejects(
        () => fetchJson('https://example.test/slow-body', { timeoutMs: 900, label: 'NYC API', validate: (d) => d }),
        /NYC API timed out after 900ms/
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

  it('rejects oversized Content-Length before reading and cancels response body', async () => {
    let pulled = false;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        pulled = true;
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    globalThis.fetch = (async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-length': '1024' },
      })) as typeof fetch;

    await assert.rejects(
      () => fetchJson('https://example.test/huge', { maxBytes: 100, label: 'NYC API', validate: (d) => d }),
      /NYC API response exceeded 100 bytes/
    );
    assert.equal(pulled, false);
    assert.equal(cancelled, true);
  });

  it('rejects oversized streamed bodies without Content-Length and cancels stream', async () => {
    let cancelled = false;
    let chunkIndex = 0;
    const chunks = [
      new TextEncoder().encode('{"data":"'),
      new TextEncoder().encode('a'.repeat(50)),
      new TextEncoder().encode('"}'),
    ];
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIndex < chunks.length) {
          controller.enqueue(chunks[chunkIndex++]);
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    globalThis.fetch = (async () => new Response(stream, { status: 200 })) as typeof fetch;

    await assert.rejects(
      () => fetchJson('https://example.test/chunked', { maxBytes: 20, label: 'NYC Open Data', validate: (d) => d }),
      /NYC Open Data response exceeded 20 bytes/
    );
    assert.equal(cancelled, true);
    assert.equal(chunkIndex, 2);
  });

  it('accepts payloads at or below maxBytes and handles split multi-byte UTF-8 chunks', async () => {
    const payload = JSON.stringify({ icon: '🗽', city: 'NYC' });
    const bytes = new TextEncoder().encode(payload);
    // Split directly inside the 4-byte UTF-8 sequence for '🗽'
    const iconStart = bytes.indexOf(0xf0);
    assert.ok(iconStart > 0);
    const part1 = bytes.slice(0, iconStart + 2);
    const part2 = bytes.slice(iconStart + 2);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(part1);
        controller.enqueue(part2);
        controller.close();
      },
    });
    globalThis.fetch = (async () => new Response(stream, { status: 200 })) as typeof fetch;

    const result = await fetchJson('https://example.test/utf8', {
      maxBytes: bytes.byteLength,
      validate: (d) => d as { icon: string; city: string },
    });
    assert.deepEqual(result, { icon: '🗽', city: 'NYC' });

    // One byte smaller than the UTF-8 byte length must fail
    globalThis.fetch = (async () => new Response(payload, { status: 200 })) as typeof fetch;
    await assert.rejects(
      () => fetchJson('https://example.test/utf8-over', { maxBytes: bytes.byteLength - 1, validate: (d) => d }),
      new RegExp(`HTTP request response exceeded ${bytes.byteLength - 1} bytes`)
    );
  });

  it('ignores invalid Content-Length headers and enforces streaming byte cap', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-length': 'not-a-number' },
      })) as typeof fetch;

    const okResult = await fetchJson('https://example.test/bad-cl', {
      maxBytes: 64,
      validate: (d) => (d as { ok: boolean }).ok,
    });
    assert.equal(okResult, true);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: 'x'.repeat(50) }), {
        status: 200,
        headers: { 'content-length': '-10' },
      })) as typeof fetch;

    await assert.rejects(
      () => fetchJson('https://example.test/neg-cl', { maxBytes: 20, validate: (d) => d }),
      /HTTP request response exceeded 20 bytes/
    );
  });

  it('handles responses with a null body cleanly', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 200 })) as typeof fetch;
    await assert.rejects(
      () => fetchJson('https://example.test/empty', { label: 'NYC API', validate: (d) => d }),
      /NYC API returned invalid JSON/
    );
  });

  it('preserves size-limit error when reader.releaseLock throws after cancel', async () => {
    let cancelled = false;
    let releaseLockCalled = false;
    const chunk = new TextEncoder().encode('x'.repeat(25));
    const fakeResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      body: {
        getReader() {
          return {
            async read() {
              return { done: false, value: chunk };
            },
            async cancel() {
              cancelled = true;
            },
            releaseLock() {
              releaseLockCalled = true;
              throw new TypeError('Reader lock already released');
            },
          };
        },
      },
    } as unknown as Response;

    globalThis.fetch = (async () => fakeResponse) as typeof fetch;

    await assert.rejects(
      () => fetchJson('https://example.test/release-throws', { maxBytes: 20, label: 'NYC Open Data', validate: (d) => d }),
      /NYC Open Data response exceeded 20 bytes/
    );
    assert.equal(cancelled, true);
    assert.equal(releaseLockCalled, true);
  });
});
