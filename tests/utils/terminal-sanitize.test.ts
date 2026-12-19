import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeTerminalLine,
  sanitizeInlineText,
  sanitizeTerminalText,
  sanitizeFields,
} from '../../src/utils/terminal-sanitize.js';

describe('terminal-sanitize', () => {
  it('strips OSC 8, OSC 52, CSI, DCS/APC/PM/SOS, 2-byte ESC, C1, and CR spoofing', () => {
    assert.equal(sanitizeTerminalLine('\x1b]8;;https://evil.example\x07click\x1b]8;;\x07'), 'click');
    assert.equal(sanitizeTerminalLine('ok\x1b]52;c;YWJj\x07\x1b]52;c;ZGVm\x1b\\done'), 'okdone');
    assert.equal(sanitizeTerminalLine('\x1b[31mRed\x1b[2J\x1b[0m'), 'Red');
    assert.equal(sanitizeTerminalLine('a\x1bP1$r0m\x1b\\b\x1b_apc\x1b\\c\x1b^pm\x1b\\d\x1bXsos\x1b\\e'), 'abcde');
    assert.equal(sanitizeTerminalLine('\x1bc\x1b(Bplain'), 'plain');
    assert.equal(sanitizeTerminalLine('\x9b31mC1\x9b0m\x9d8;;https://evil.example\x9clink\x9d8;;\x9c'), 'C1link');
    assert.equal(sanitizeTerminalLine('Spoof\rReal\nLine\tTab\x7f\x00'), 'SpoofRealLineTab');
  });

  it('turns CR/LF/TAB into spaces in inline text while stripping ANSI and control chars', () => {
    assert.equal(sanitizeInlineText('Resolved.\nThank you.'), 'Resolved. Thank you.');
    assert.equal(sanitizeInlineText('\x1b[31m123 Main St\x1b[0m\r\nBrooklyn,\tNY\x07'), '123 Main St Brooklyn, NY');
  });

  it('preserves intentional newlines, tabs, Unicode, emoji, and box-drawing in multi-line text', () => {
    const input = '╔═╗\n📋 \x1b[31mJosé\x1b[0m\r\n\t❌ Café — 123 Main St.\x07';
    assert.equal(sanitizeTerminalText(input), '╔═╗\n📋 José\n\t❌ Café — 123 Main St.');
  });

  it('sanitizes string values in fields, preserves booleans/nulls, and skips prototype-polluting keys', () => {
    const parsed = JSON.parse('{"__proto__":"x","constructor":"y","prototype":"z","address":"\\u001b[31m123 Main St\\nBrooklyn, NY\\u001b[0m","empty":"\\u001b[31m\\u001b[0m","flag":true,"note":null}');
    assert.deepEqual(
      sanitizeFields(parsed, true),
      { address: '123 Main St Brooklyn, NY', flag: true, note: null }
    );
  });
});
