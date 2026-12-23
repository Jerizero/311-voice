import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatUserError, tagErrorService } from '../../src/utils/errors.js';

describe('formatUserError', () => {
  it('maps HTTP 401, 403, 404, 429, and 5xx errors to plain-language guidance', () => {
    for (const err of [
      Object.assign(new Error('GoogleGenerativeAIFetchError: [401 Unauthorized]'), { status: 401 }),
      new Error('Request failed with [403 Forbidden] API_KEY_INVALID'),
    ]) {
      const msg = formatUserError(err);
      assert.ok(msg.includes('GEMINI_API_KEY') && !msg.includes('GoogleGenerativeAIFetchError'), `got: ${msg}`);
    }
    assert.ok(formatUserError(Object.assign(new Error('Model not found'), { status: 404 })).toLowerCase().includes('not found'));
    assert.ok(formatUserError(Object.assign(new Error('[429 Too Many Requests]'), { status: 429 })).toLowerCase().includes('rate limit'));
    assert.ok(formatUserError(Object.assign(new Error('[503 Service Unavailable]'), { status: 503 })).toLowerCase().includes('temporarily unavailable'));
  });

  it('preserves missing API key guidance instead of falling back to a generic error', () => {
    const msg = formatUserError(new Error('GEMINI_API_KEY or GOOGLE_API_KEY environment variable required'));
    assert.ok(msg.includes('GEMINI_API_KEY') && msg.includes('GOOGLE_API_KEY'), `got: ${msg}`);
    assert.ok(!msg.includes('Something went wrong'), `got: ${msg}`);
  });

  it('uses Gemini wording only for Gemini-origin errors and neutral wording for other services', () => {
    const nyc403 = formatUserError(new Error('NYC Open Data error: 403 Forbidden'));
    assert.ok(!nyc403.includes('Gemini') && !nyc403.includes('GEMINI_API_KEY'), `got: ${nyc403}`);
    assert.ok(nyc403.toLowerCase().includes('service'), `got: ${nyc403}`);

    const nyc404 = formatUserError(new Error('NYC Open Data error: 404 Not Found'));
    assert.ok(!nyc404.includes('Gemini'), `got: ${nyc404}`);
    assert.ok(nyc404.toLowerCase().includes('not found'), `got: ${nyc404}`);

    const nyc429 = formatUserError(new Error('NYC Geosearch error: 429 Too Many Requests'));
    assert.ok(!nyc429.includes('Gemini'), `got: ${nyc429}`);
    assert.ok(nyc429.toLowerCase().includes('rate limit'), `got: ${nyc429}`);

    const gemini403 = formatUserError(tagErrorService(Object.assign(new Error('Forbidden'), { status: 403 }), 'gemini'));
    assert.ok(gemini403.includes('GEMINI_API_KEY'), `got: ${gemini403}`);

    const gemini404 = formatUserError(tagErrorService(Object.assign(new Error('Not Found'), { status: 404 }), 'gemini'));
    assert.ok(gemini404.includes('Gemini'), `got: ${gemini404}`);

    const gemini429 = formatUserError(tagErrorService(Object.assign(new Error('Quota exceeded'), { status: 429 }), 'gemini'));
    assert.ok(gemini429.includes('Gemini'), `got: ${gemini429}`);
  });

  it('maps timeout, network, and SQLite errors without leaking raw details', () => {
    for (const err of [
      Object.assign(new Error('Gemini request timed out after 30000ms'), { name: 'TimeoutError' }),
      Object.assign(new Error('aborted'), { name: 'GoogleGenerativeAIAbortError' }),
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    ]) {
      assert.ok(formatUserError(err).toLowerCase().includes('timed out'));
    }
    for (const err of [
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }),
    ]) {
      const msg = formatUserError(err);
      assert.ok(msg.toLowerCase().includes('network error') && msg.toLowerCase().includes('internet connection'));
    }
    const busy = formatUserError(Object.assign(new Error('database is locked'), { name: 'SqliteError', code: 'SQLITE_BUSY' }));
    assert.ok(busy.toLowerCase().includes('database is busy'));
    const ro = formatUserError(Object.assign(new Error('attempt to write a readonly database'), { name: 'SqliteError', code: 'SQLITE_READONLY' }));
    assert.ok(ro.includes('~/.311-voice') && !ro.includes('attempt to write'));
  });

  it('logs raw error details only when LOG_LEVEL=debug', () => {
    const originalLevel = process.env.LOG_LEVEL;
    const originalLog = console.log;
    const logged: unknown[][] = [];
    console.log = (...args: unknown[]) => logged.push(args);
    try {
      delete process.env.LOG_LEVEL;
      const fallback = formatUserError(new Error('secret raw stack detail'));
      assert.ok(fallback.includes('--verbose') && !fallback.includes('secret raw stack detail'));
      assert.equal(logged.length, 0);

      process.env.LOG_LEVEL = 'debug';
      formatUserError(new Error('secret raw stack detail'));
      assert.equal(logged.length, 1);
      assert.equal(logged[0][0], '[DEBUG]');
    } finally {
      console.log = originalLog;
      if (originalLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = originalLevel;
    }
  });
});
