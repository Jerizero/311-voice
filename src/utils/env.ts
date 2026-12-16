/**
 * Loads environment variables from a `.env` file using Node 22's native
 * `process.loadEnvFile` without overwriting already-set `process.env` values.
 * Silently ignores missing files (`ENOENT`) and logs a concise warning to
 * `stderr` for other read errors instead of crashing.
 */
export function loadEnv(envPath?: string): void {
  try {
    if (envPath === undefined) {
      process.loadEnvFile();
    } else {
      process.loadEnvFile(envPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const target = envPath ?? '.env';
    console.error(`Warning: failed to load ${target}: ${message}`);
  }
}
