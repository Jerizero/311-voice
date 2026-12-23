import { logger } from './logger.js';

const NETWORK_CODES = new Set([
  'ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'UND_ERR_SOCKET',
]);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT']);
const errorServices = new WeakMap<object, 'gemini'>();

/** Tag an error as originating from a specific external service (e.g. Gemini). */
export function tagErrorService<T>(error: T, service: 'gemini'): T {
  if (typeof error === 'object' && error !== null) {
    errorServices.set(error, service);
  }
  return error;
}

interface ErrorLike {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  cause?: unknown;
}

const asRecord = (v: unknown): ErrorLike | null =>
  typeof v === 'object' && v !== null ? (v as ErrorLike) : null;

function isGeminiError(error: unknown, name: string, message: string): boolean {
  if (typeof error === 'object' && error !== null && errorServices.get(error) === 'gemini') {
    return true;
  }
  return name.startsWith('GoogleGenerativeAI') || /GoogleGenerativeAI|\bGemini\b/i.test(message);
}

function extractCode(error: unknown): string | undefined {
  const err = asRecord(error);
  if (typeof err?.code === 'string') return err.code;
  const cause = asRecord(err?.cause);
  return typeof cause?.code === 'string' ? cause.code : undefined;
}

function extractStatus(error: unknown, message: string): number | undefined {
  const err = asRecord(error);
  if (typeof err?.status === 'number') return err.status;
  if (typeof err?.statusCode === 'number') return err.statusCode;
  const match = message.match(/(?:\[|\bstatus\s*[:=]?\s*|\bHTTP\s+|\berror:\s*)(401|403|404|429|5\d{2})\b/i);
  return match ? Number(match[1]) : undefined;
}

/** Format an API, network, timeout, or SQLite error into plain-language CLI guidance. */
export function formatUserError(error: unknown): string {
  logger.debug('  → Error details:', error);

  const err = asRecord(error);
  const name = typeof err?.name === 'string' ? err.name : '';
  const message = error instanceof Error ? error.message : typeof err?.message === 'string' ? err.message : '';
  const code = extractCode(error);

  if (
    name === 'TimeoutError' || name === 'AbortError' || name === 'GoogleGenerativeAIAbortError' ||
    (code !== undefined && TIMEOUT_CODES.has(code)) || /\btimed?\s*out\b/i.test(message)
  ) {
    return 'The request timed out. Please try again in a moment.';
  }
  if (name === 'SqliteError' || code?.startsWith('SQLITE_') || /\bsqlite\b/i.test(message)) {
    return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || /database is locked/i.test(message)
      ? 'The local complaint database is busy. Wait a moment for any other 311-voice session to finish and try again.'
      : 'Could not access the local complaint database. Check file permissions for ~/.311-voice and try again.';
  }
  if (/API[_\s-]?KEY.*required/i.test(message)) {
    return 'Missing Gemini API key. Set GEMINI_API_KEY or GOOGLE_API_KEY in your environment and try again.';
  }

  const status = extractStatus(error, message);
  const gemini = isGeminiError(error, name, message);
  if (status === 401 || status === 403 || /API[_\s-]?KEY[_\s-]?INVALID|invalid api key/i.test(message)) {
    return gemini || /API[_\s-]?KEY[_\s-]?INVALID/i.test(message)
      ? 'Gemini API authentication failed. Check that GEMINI_API_KEY is valid and has access, then try again.'
      : 'The service rejected the request due to an authentication or permission error. Please try again later.';
  }
  if (status === 404) {
    return gemini
      ? 'The configured Gemini model or endpoint was not found. Check your API configuration or try again later.'
      : 'The requested service resource was not found. Please try again later.';
  }
  if (status === 429 || /rate limit|too many requests|resource exhausted|quota/i.test(message)) {
    return gemini
      ? 'Gemini API rate limit reached. Wait a moment and try again.'
      : 'The service rate limit was reached. Wait a moment and try again.';
  }
  if (status !== undefined && status >= 500 && status < 600) {
    return 'The service is temporarily unavailable. Please wait a moment and try again.';
  }
  if (
    (code !== undefined && NETWORK_CODES.has(code)) ||
    /fetch failed|network error|ECONNREFUSED|ENOTFOUND|ECONNRESET|EAI_AGAIN|ENETUNREACH|socket hang up/i.test(message)
  ) {
    return 'Could not reach the service due to a network error. Check your internet connection and try again.';
  }
  return 'Something went wrong while processing your request. Please try again (run with --verbose for details).';
}
