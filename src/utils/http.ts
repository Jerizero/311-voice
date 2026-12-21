export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export interface FetchJsonOptions<T> {
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  label?: string;
  validate: (data: unknown) => T;
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isTimeoutError = (e: unknown): boolean =>
  isRecord(e) && (e.name === 'TimeoutError' || e.name === 'AbortError');

function parseContentLength(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : Infinity;
}

async function readResponseText(response: Response, maxBytes: number, label: string): Promise<string> {
  const contentLength = parseContentLength(response.headers.get('content-length'));
  if (contentLength !== null && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${label} response exceeded ${maxBytes} bytes`);
  }

  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const chunks: string[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label} response exceeded ${maxBytes} bytes`);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if the reader lock was already released (e.g. after cancel()).
    }
  }

  return chunks.join('');
}

export async function fetchJson<T>(url: string, options: FetchJsonOptions<T>): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const label = options.label ?? 'HTTP request';

  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`${label} maxBytes must be a non-negative finite number`);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json', ...options.headers },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) throw new Error(`${label} timed out after ${timeoutMs}ms`, { cause: error });
    throw error;
  }

  if (!response.ok) {
    throw new Error(`${label} error: ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
  }

  let text: string;
  try {
    text = await readResponseText(response, maxBytes, label);
  } catch (error) {
    if (isTimeoutError(error)) throw new Error(`${label} timed out after ${timeoutMs}ms`, { cause: error });
    throw error;
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return options.validate(data);
}
