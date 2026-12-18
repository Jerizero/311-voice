# 311-voice

Natural-language CLI for drafting, geocoding, preparing, and tracking NYC 311 complaints backed by SQLite.

## Setup

```bash
nvm use          # Node 22 (.nvmrc) required for better-sqlite3 native binary
npm install
npm run build
```

## Usage

```bash
npm start
# or without launching the browser portal step:
node dist/index.js --no-browser
```

## Checks

Run local verification on Node 22 (`.nvmrc`):

```bash
npm test
npm run build
npm run audit
```

### Automated CI and security checks

GitHub Actions automatically runs on pull requests and pushes to `master` (plus weekly schedules for security checks):

- **Build and test** (`.github/workflows/ci.yml`): installs dependencies with `npm ci` on Node 22 from `.nvmrc`, compiles TypeScript (`npm run build`), and runs the test suite including `better-sqlite3` verification (`npm test`).
- **Dependency audit** (`.github/workflows/ci.yml`): runs `npm run audit` (`npm audit --audit-level=high`) against `package-lock.json` on PRs, pushes, and weekly.
- **Secret scanning** (`.github/workflows/ci.yml`): runs `gitleaks` against commit diffs and repository history using `.gitleaks.toml` (allowing the placeholder in `.env.example`).
- **Static analysis** (`.github/workflows/codeql.yml`): runs CodeQL for `javascript-typescript` on PRs, pushes, and weekly.
- **Dependency updates** (`.github/dependabot.yml`): opens weekly Dependabot pull requests for `npm` packages and SHA-pinned `github-actions` versions.

