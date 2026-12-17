import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '../../src/utils/env.js';

const MANAGED_KEYS = ['GEMINI_API_KEY', 'LOG_LEVEL'] as const;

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
});
