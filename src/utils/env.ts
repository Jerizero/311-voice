import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT_ENV = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');

function loadEnvFile(target: string): void {
  if (!existsSync(target)) {
    return;
  }
  try {
    process.loadEnvFile(target);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Warning: failed to load ${target}: ${message}`);
  }
}

/**
 * Loads environment variables from a `.env` file using Node 22's native
 * `process.loadEnvFile` without overwriting already-set `process.env` values.
 * When `envPath` is omitted, checks `.env` in the current working directory
 * first and falls back to the package root `.env`. Silently ignores missing
 * files and logs a concise warning to `stderr` for read errors instead of
 * crashing.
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
