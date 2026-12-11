/**
 * Shared zero-dependency HTTP JSON helper with bounded timeouts and runtime validation.
 */

export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export interface FetchJsonOptions<T> {
  /** Request timeout in milliseconds (default: 10000). */
  timeoutMs?: number;
  /** Additional HTTP headers merged over default Accept: application/json. */
  headers?: Record<string, string>;
  /** Service label used in error messages (default: 'HTTP request'). */
  label?: string;
  /** Runtime validator that converts unknown JSON into T or throws on invalid payloads. */
  validate: (data: unknown) => T;
}

function isTimeoutOrAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return false;
  }
  const name = (error as { name: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/**
 * Fetch JSON from a URL with an AbortSignal.timeout deadline, HTTP status check,
 * JSON parsing error handling, and caller-supplied runtime validation.
 */
export async function fetchJson<T>(
  url: string,
  options: FetchJsonOptions<T>
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const label = options.label ?? 'HTTP request';
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...options.headers,
  };

  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutOrAbortError(error)) {
      throw new Error(`${label} timed out after ${timeoutMs}ms`, { cause: error });
    }
    throw error;
  }

  if (!response.ok) {
    const statusText = response.statusText ? ` ${response.statusText}` : '';
    throw new Error(`${label} error: ${response.status}${statusText}`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    if (isTimeoutOrAbortError(error)) {
      throw new Error(`${label} timed out after ${timeoutMs}ms`, { cause: error });
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} returned invalid JSON: ${detail}`, { cause: error });
  }

  return options.validate(data);
}
