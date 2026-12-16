import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatUserError } from '../../src/utils/errors.js';

describe('formatUserError', () => {
  it('maps HTTP 401/403, 404, 429, and 5xx errors to plain-language guidance', () => {
    const err401 = Object.assign(new Error('https://generativelanguage.googleapis.com [401 Unauthorized]'), { status: 401 });
    for (const err of [err401, new Error('[403 Forbidden] API key not valid')]) {
      const msg = formatUserError(err);
      assert.match(msg, /GEMINI_API_KEY/);
      assert.ok(!msg.includes('generativelanguage.googleapis.com'));
    }
    assert.match(formatUserError(Object.assign(new Error('not found'), { status: 404 })), /404/);
    assert.match(formatUserError(Object.assign(new Error('quota'), { status: 429 })), /rate limit/i);
    assert.match(formatUserError(Object.assign(new Error('down'), { status: 503 })), /temporarily unavailable/i);
  });

  it('maps timeout, network, SQLite, and unknown errors cleanly', () => {
    assert.match(formatUserError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), /timed out/i);
    assert.match(formatUserError(new TypeError('fetch failed', { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) })), /network/i);
    assert.match(formatUserError(Object.assign(new Error('database is locked'), { name: 'SqliteError', code: 'SQLITE_BUSY' })), /busy/i);
    assert.match(formatUserError(Object.assign(new Error('cant open'), { name: 'SqliteError', code: 'SQLITE_CANTOPEN' })), /local complaint history/i);
    assert.match(formatUserError('raw string'), /--verbose/);
  });

  it('logs raw details only when LOG_LEVEL=debug', () => {
    const prev = process.env.LOG_LEVEL;
    const origLog = console.log;
    const logged: unknown[][] = [];
    console.log = (...args: unknown[]) => logged.push(args);
    try {
      process.env.LOG_LEVEL = 'info';
      formatUserError(new Error('raw detail'));
      assert.equal(logged.length, 0);
      process.env.LOG_LEVEL = 'debug';
      formatUserError(new Error('raw detail'));
      assert.equal(logged.length, 1);
      assert.equal(logged[0][0], '[DEBUG]');
    } finally {
      console.log = origLog;
      if (prev === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = prev;
    }
  });
});
