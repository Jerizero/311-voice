import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '../../src/utils/env.js';

const MANAGED_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'LOG_LEVEL',
  'GEO_OFFLINE',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'UNRELATED_MARKER_VAR',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'BROWSER',
  'HTTPS_PROXY',
] as const;

const savedEnv = new Map<string, string | undefined>();
for (const key of MANAGED_KEYS) {
  savedEnv.set(key, process.env[key]);
}

const originalConsoleError = console.error;
const originalCwd = process.cwd();
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), '311-voice-env-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.chdir(originalCwd);
  console.error = originalConsoleError;
  for (const key of MANAGED_KEYS) {
    const prev = savedEnv.get(key);
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('loadEnv', () => {
  it('loads GEMINI_API_KEY from a temporary .env file', () => {
    delete process.env.GEMINI_API_KEY;
    const dir = makeTempDir();
    const envFile = join(dir, '.env');
    writeFileSync(envFile, 'GEMINI_API_KEY=from_dotenv_file\n');

    loadEnv(envFile);

    assert.equal(process.env.GEMINI_API_KEY, 'from_dotenv_file');
  });

  it('loads .env from the current working directory when no path is passed', () => {
    delete process.env.GEMINI_API_KEY;
    const dir = makeTempDir();
    writeFileSync(join(dir, '.env'), 'GEMINI_API_KEY=from_cwd_dotenv\n');

    process.chdir(dir);
    loadEnv();

    assert.equal(process.env.GEMINI_API_KEY, 'from_cwd_dotenv');
  });

  it('keeps existing process.env values without overwriting them', () => {
    process.env.GEMINI_API_KEY = 'from_shell_export';
    process.env.LOG_LEVEL = 'debug';
    const dir = makeTempDir();
    const envFile = join(dir, '.env');
    writeFileSync(envFile, 'GEMINI_API_KEY=from_dotenv_file\nLOG_LEVEL=info\n');

    loadEnv(envFile);

    assert.equal(process.env.GEMINI_API_KEY, 'from_shell_export');
    assert.equal(process.env.LOG_LEVEL, 'debug');
  });

  it('silently ignores missing .env files (ENOENT)', () => {
    const warnings: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      warnings.push(args);
    };
    const dir = makeTempDir();

    assert.doesNotThrow(() => loadEnv(join(dir, 'does-not-exist.env')));
    assert.equal(warnings.length, 0);
  });

  it('logs a concise stderr warning and does not throw for unreadable paths', () => {
    const warnings: string[] = [];
    console.error = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    const dir = makeTempDir();

    // Passing a directory path triggers EISDIR regardless of user privileges.
    assert.doesNotThrow(() => loadEnv(dir));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^Warning: failed to load /);
    assert.ok(warnings[0].includes(dir));
  });

  it('logs a concise stderr warning when an existing .env file is unreadable (chmod 000)', (t) => {
    if (process.getuid?.() === 0) {
      t.skip('root bypasses chmod 000 read permissions');
      return;
    }
    const warnings: string[] = [];
    console.error = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    const dir = makeTempDir();
    const envFile = join(dir, '.env');
    writeFileSync(envFile, 'GEMINI_API_KEY=secret\n');
    chmodSync(envFile, 0o000);

    try {
      assert.doesNotThrow(() => loadEnv(envFile));
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /^Warning: failed to load /);
      assert.ok(warnings[0].includes(envFile));
    } finally {
      chmodSync(envFile, 0o600);
    }
  });

  it('falls back to the package root .env when cwd has no .env', () => {
    delete process.env.GEMINI_API_KEY;
    const emptyCwd = makeTempDir();
    const pkgDir = makeTempDir();
    const pkgEnv = join(pkgDir, '.env');
    writeFileSync(pkgEnv, 'GEMINI_API_KEY=from_package_root\n');

    process.chdir(emptyCwd);
    loadEnv(undefined, pkgEnv);

    assert.equal(process.env.GEMINI_API_KEY, 'from_package_root');
  });

  it('prefers cwd .env over package root .env when both exist', () => {
    delete process.env.GEMINI_API_KEY;
    const cwdDir = makeTempDir();
    const pkgDir = makeTempDir();
    writeFileSync(join(cwdDir, '.env'), 'GEMINI_API_KEY=from_cwd\n');
    const pkgEnv = join(pkgDir, '.env');
    writeFileSync(pkgEnv, 'GEMINI_API_KEY=from_package_root\n');

    process.chdir(cwdDir);
    loadEnv(undefined, pkgEnv);

    assert.equal(process.env.GEMINI_API_KEY, 'from_cwd');
  });

  it('rejects non-allowlisted keys from cwd and fallback .env files', () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    delete process.env.UNRELATED_MARKER_VAR;
    delete process.env.LD_PRELOAD;
    delete process.env.DYLD_INSERT_LIBRARIES;
    delete process.env.BROWSER;
    delete process.env.HTTPS_PROXY;

    const cwdDir = makeTempDir();
    const pkgDir = makeTempDir();
    writeFileSync(
      join(cwdDir, '.env'),
      [
        'GEMINI_API_KEY=allowed_key',
        'NODE_TLS_REJECT_UNAUTHORIZED=0',
        'UNRELATED_MARKER_VAR=injected_from_cwd',
        'LD_PRELOAD=/tmp/evil.so',
        'DYLD_INSERT_LIBRARIES=/tmp/evil.dylib',
        'BROWSER=/tmp/evil-browser',
        'HTTPS_PROXY=http://127.0.0.1:8080',
      ].join('\n') + '\n'
    );
    const pkgEnv = join(pkgDir, '.env');
    writeFileSync(
      pkgEnv,
      'NODE_TLS_REJECT_UNAUTHORIZED=0\nUNRELATED_MARKER_VAR=injected_from_pkg\n'
    );

    process.chdir(cwdDir);
    loadEnv(undefined, pkgEnv);

    assert.equal(process.env.GEMINI_API_KEY, 'allowed_key');
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
    assert.equal(process.env.UNRELATED_MARKER_VAR, undefined);
    assert.equal(process.env.LD_PRELOAD, undefined);
    assert.equal(process.env.DYLD_INSERT_LIBRARIES, undefined);
    assert.equal(process.env.BROWSER, undefined);
    assert.equal(process.env.HTTPS_PROXY, undefined);
  });

  it('loads all allowlisted application keys when unset without overwriting shell exports', () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.LOG_LEVEL;
    delete process.env.GEO_OFFLINE;
    process.env.GOOGLE_API_KEY = 'from_shell_google_key';

    const cwdDir = makeTempDir();
    const pkgDir = makeTempDir();
    writeFileSync(
      join(cwdDir, '.env'),
      'GEMINI_API_KEY=from_cwd_gemini\nGOOGLE_API_KEY=from_cwd_google\nLOG_LEVEL=debug\n'
    );
    const pkgEnv = join(pkgDir, '.env');
    writeFileSync(
      pkgEnv,
      'GEMINI_API_KEY=from_pkg_gemini\nLOG_LEVEL=error\nGEO_OFFLINE=1\n'
    );

    process.chdir(cwdDir);
    loadEnv(undefined, pkgEnv);

    assert.equal(process.env.GEMINI_API_KEY, 'from_cwd_gemini');
    assert.equal(process.env.GOOGLE_API_KEY, 'from_shell_google_key');
    assert.equal(process.env.LOG_LEVEL, 'debug');
    assert.equal(process.env.GEO_OFFLINE, '1');
  });
});
