import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatUserError } from '../../src/utils/errors.js';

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
