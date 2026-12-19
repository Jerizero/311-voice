import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { logger } from '../../src/utils/logger.js';

const originalLog = console.log;
const originalLevel = process.env.LOG_LEVEL;
afterEach(() => {
  console.log = originalLog;
  if (originalLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = originalLevel;
});

describe('logger sanitization', () => {
  it('sanitizes string arguments and Error.message across all log levels', () => {
    process.env.LOG_LEVEL = 'debug';
    const captured: unknown[][] = [];
    console.log = (...args: unknown[]) => { captured.push(args); };
    logger.debug('raw \x1b[31mtext\x1b[0m\rspoof');
    logger.info('\x1b]8;;https://evil.example\x07click\x1b]8;;\x07');
    logger.warn(new Error('\x1b]52;c;YWJj\x07boom\x9b2J'));
    logger.error('fail:', new Error('bad\r\x1b[31merr\x1b[0m'));
    assert.deepEqual(captured, [
      ['[DEBUG]', 'raw textspoof'],
      ['click'],
      ['[WARN]', 'Error: boom'],
      ['[ERROR]', 'fail:', 'Error: baderr'],
    ]);
  });
});
