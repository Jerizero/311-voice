# 311-voice

Natural-language CLI for drafting, geocoding, preparing, and tracking NYC 311 complaints backed by SQLite.

## Setup

```bash
nvm use          # Node 22 (.nvmrc) required for better-sqlite3 native binary
npm install
cp .env.example .env  # then set GEMINI_API_KEY in .env
npm run build
```

You can also export `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) directly in your shell instead of using `.env`.

## Usage

```bash
npm start
# or without launching the browser portal step:
node dist/index.js --no-browser
```

## Checks

```bash
npm test
npm run build
```
