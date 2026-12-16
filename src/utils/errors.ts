import { isRecord } from './http.js';
import { logger } from './logger.js';

const NETWORK_CODES = new Set([
  'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);

function extractHttpStatus(error: unknown, message: string): number | null {
  if (isRecord(error) && typeof error.status === 'number') return error.status;
  if (isRecord(error) && isRecord(error.cause) && typeof error.cause.status === 'number') return error.cause.status;
  const match = message.match(/(?:\[|HTTP\s+|status(?:\s+code)?[:\s]+|error:\s*)(4\d\d|5\d\d)\b/i);
  return match ? Number(match[1]) : null;
}

function getField(error: unknown, key: 'name' | 'code'): string {
  if (isRecord(error) && typeof error[key] === 'string') return error[key];
  if (isRecord(error) && isRecord(error.cause) && typeof error.cause[key] === 'string') return error.cause[key];
  return '';
}

/** Map API, network, timeout, and SQLite errors to plain-language recovery guidance. */
export function formatUserError(error: unknown): string {
  logger.debug('  → Error details:', error);

  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const name = getField(error, 'name');
  const code = getField(error, 'code');

  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || /database is locked/i.test(message)) {
    return 'Local storage is busy because another process is using it. Wait a moment and try again.';
  }
  if (name === 'SqliteError' || code.startsWith('SQLITE_') || /sqlite/i.test(message)) {
    return "Couldn't read or save local complaint history. Check permissions for ~/.311-voice/complaints.db and try again.";
  }
  if (
    name === 'TimeoutError' || name === 'AbortError' || name === 'GoogleGenerativeAIAbortError' ||
    code === 'ETIMEDOUT' || /timed?\s*out|aborted|ETIMEDOUT/i.test(message)
  ) {
    return 'The request timed out. Check your connection and try again.';
  }

  const status = extractHttpStatus(error, message);
  if (status === 401 || status === 403 || /API_KEY_INVALID|API key not valid/i.test(message)) {
    return 'Authentication failed with the Gemini API. Check that GEMINI_API_KEY is valid and has access, then try again.';
  }
  if (status === 404) {
    return 'The configured Gemini model or endpoint was not found (404). Check your API access or update 311-voice, then try again.';
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|rate limit|quota/i.test(message)) {
    return 'Gemini API rate limit reached. Wait a moment and try again.';
  }
  if (status !== null && status >= 500 && status <= 599) {
    return 'The service is temporarily unavailable. Wait a moment and try again.';
  }
  if (NETWORK_CODES.has(code) || /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|network/i.test(message)) {
    return "Couldn't reach the service due to a network error. Check your internet connection and try again.";
  }

  return 'Something went wrong. Try again, or run with --verbose for details.';
}
