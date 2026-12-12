export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export interface FetchJsonOptions<T> {
  timeoutMs?: number;
  headers?: Record<string, string>;
  label?: string;
  validate: (data: unknown) => T;
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isTimeoutError = (e: unknown): boolean =>
  isRecord(e) && (e.name === 'TimeoutError' || e.name === 'AbortError');

export async function fetchJson<T>(url: string, options: FetchJsonOptions<T>): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const label = options.label ?? 'HTTP request';

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json', ...options.headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) throw new Error(`${label} timed out after ${timeoutMs}ms`, { cause: error });
    throw error;
  }

  if (!response.ok) {
    throw new Error(`${label} error: ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    if (isTimeoutError(error)) throw new Error(`${label} timed out after ${timeoutMs}ms`, { cause: error });
    throw new Error(`${label} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return options.validate(data);
}
