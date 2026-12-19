/** Pure TypeScript sanitizer stripping ANSI escape sequences and unsafe C0/C1 control characters. */

const ANSI_ESCAPE_RE = new RegExp(
  [
    '(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]', // CSI (7-bit and 8-bit)
    '(?:\\x1b\\]|\\x9d)(?:[^\\x07\\x1b\\x9c]|\\x1b(?!\\\\))*(?:\\x07|\\x1b\\\\|\\x9c|$)', // OSC
    '(?:\\x1b[PX^_]|[\\x90\\x98\\x9e\\x9f])(?:[^\\x1b\\x9c]|\\x1b(?!\\\\))*(?:\\x1b\\\\|\\x9c|$)', // DCS/SOS/PM/APC
    '\\x1b[ -/]*[0-~]', // Two-byte and nF ESC sequences
  ].join('|'),
  'g'
);

const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const MULTI_LINE_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const INLINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const INLINE_WHITESPACE_RE = /[ \t]*[\r\n\t]+[ \t]*/g;

/** Strip ANSI escapes and all C0/DEL/C1 control characters (including CR, LF, TAB). */
export function sanitizeTerminalLine(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '').replace(SINGLE_LINE_CONTROL_RE, '');
}

/** Strip ANSI escapes and unsafe C0/DEL/C1 controls, turning CR/LF/TAB into spaces. */
export function sanitizeInlineText(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(INLINE_CONTROL_RE, '')
    .replace(INLINE_WHITESPACE_RE, ' ')
    .trim();
}

/** Strip ANSI escapes and unsafe C0/DEL/C1 control characters while preserving LF and TAB. */
export function sanitizeTerminalText(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '').replace(MULTI_LINE_CONTROL_RE, '');
}

/** Sanitize string values in a complaint fields map, preserving booleans and nulls. */
export function sanitizeFields(
  fields: Record<string, string | boolean | null>,
  dropBlank = false
): Record<string, string | boolean | null> {
  const result: Record<string, string | boolean | null> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (typeof value === 'string') {
      const cleaned = sanitizeInlineText(value);
      if (dropBlank && cleaned.length === 0) continue;
      result[key] = cleaned;
    } else {
      result[key] = value;
    }
  }
  return result;
}
