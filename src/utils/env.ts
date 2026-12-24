import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const PACKAGE_ROOT_ENV = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');

/** Explicit allowlist of application keys permitted from `.env` files. */
export const ALLOWED_ENV_KEYS = new Set<string>([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'LOG_LEVEL',
  'GEO_OFFLINE',
]);

function loadEnvFile(target: string): void {
  try {
    const content = readFileSync(target, 'utf8');
    const parsed = parseEnv(content);
    for (const key of ALLOWED_ENV_KEYS) {
      if (
        process.env[key] === undefined &&
        Object.hasOwn(parsed, key) &&
        parsed[key] !== undefined
      ) {
        process.env[key] = parsed[key];
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Warning: failed to load ${target}: ${message}`);
  }
}

/**
 * Loads allowlisted application environment variables from a `.env` file using
 * Node 22's native `util.parseEnv` without overwriting already-set `process.env`
 * values. When `envPath` is omitted, checks `.env` in the current working
 * directory first and falls back to the package root `.env`. Silently ignores
 * missing files and logs a concise warning to `stderr` for read errors instead
 * of crashing.
 */
export function loadEnv(envPath?: string, fallbackPath: string = PACKAGE_ROOT_ENV): void {
  if (envPath !== undefined) {
    loadEnvFile(envPath);
    return;
  }

  const cwdEnv = resolve('.env');
  loadEnvFile(cwdEnv);
  if (fallbackPath !== cwdEnv) {
    loadEnvFile(fallbackPath);
  }
}
