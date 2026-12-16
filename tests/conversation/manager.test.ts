import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Keep the assisted-submission geocode step offline and deterministic.
process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { ConversationManager, parseJsonResponse } from '../../src/conversation/manager.js';
import { listComplaints } from '../../src/storage/complaints.js';
import { prepareHandoff } from '../../src/submission/assisted.js';
import {
  mockGenerate,
  CLASSIFY_SNOW_ICE,
  CLASSIFY_SNOW_ICE_PARTIAL,
  EXTRACT_LOCATION_TYPE,
  FOLLOW_UP_LOCATION,
  MALFORMED_RESPONSE,
} from '../helpers/mock-generate.js';

describe('parseJsonResponse', () => {
  it('strips markdown code blocks', () => {
    const result = parseJsonResponse<{ foo: string }>('```json\n{"foo": "bar"}\n```');
    assert.deepEqual(result, { foo: 'bar' });
  });
});

describe('ConversationManager', () => {
  before(() => setupTestDb());
  afterEach(() => cleanTestDb());
  after(() => teardownTestDb());

  it('handles malformed LLM response gracefully', async () => {
    const gen = mockGenerate([MALFORMED_RESPONSE]);
    const mgr = new ConversationManager(undefined, false, gen);

    const response = await mgr.processMessage('ice on sidewalk');
    assert.ok(response.includes("couldn't understand"));
  });

  it('continues gathering fields after partial extraction', async () => {
    const gen = mockGenerate([
      CLASSIFY_SNOW_ICE_PARTIAL,    // classify: snow-ice, address only
      FOLLOW_UP_LOCATION,           // follow-up question
      EXTRACT_LOCATION_TYPE,        // extract locationType from user response
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    // First message: classify. A missing required field must be asked for, not confirmed.
    await mgr.processMessage('Snow at 456 Broadway');
    assert.equal(mgr.getState().currentComplaint?.type, 'snow-ice');
    assert.ok(!mgr.getState().awaitingConfirmation);

    // Second message: provide missing field
    await mgr.processMessage('it is on the sidewalk');
    // Should now have all fields and show confirmation
    assert.ok(mgr.getState().awaitingConfirmation);
  });

  it('submit hands off and awaits an SR number', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE]);
    const mgr = new ConversationManager(undefined, false, gen);

    // Classify and confirm
    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    assert.ok(mgr.getState().awaitingConfirmation);

    const response = await mgr.processMessage('submit');
    // Assisted flow: prepares the filing and waits for the SR number.
    assert.ok(response.toLowerCase().includes('ready to file'), `got: ${response}`);
    assert.ok(mgr.getState().awaitingSubmissionNumber);
    assert.ok(mgr.getState().pendingComplaintId !== null);
  });

  it('captures a pasted SR number and marks it filed', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    await mgr.processMessage('submit');
    assert.ok(mgr.getState().awaitingSubmissionNumber);

    const response = await mgr.processMessage('311-00000001');
    assert.ok(response.includes('311-00000001'), `got: ${response}`);
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);
    assert.equal(mgr.getState().currentComplaint, null);

    const filed = listComplaints({ status: 'submitted' });
    assert.equal(filed.length, 1);
    assert.equal(filed[0].confirmationNumber, '311-00000001');
  });

  it('skip after handoff keeps the complaint as a draft', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    await mgr.processMessage('submit');

    const response = await mgr.processMessage('skip');
    assert.ok(response.toLowerCase().includes('draft'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);

    const drafts = listComplaints({ status: 'draft' });
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].confirmationNumber, null);
  });

  it('rejects stalled Gemini requests on timeout and leaves messages clean', async () => {
    const mgr = new ConversationManager(undefined, false, () => new Promise<string>(() => {}), { timeoutMs: 25 });
    await assert.rejects(() => mgr.processMessage('pothole on 5th ave'), { name: 'TimeoutError' });
    assert.deepEqual(mgr.getState().messages, []);
    assert.equal(mgr.getState().currentComplaint, null);
  });

  it('rolls back messages and partial fields when classifyAndStart or continueGathering throws', async () => {
    let n = 0;
    const mgr1 = new ConversationManager(undefined, false, async () => {
      if (++n === 1) return CLASSIFY_SNOW_ICE_PARTIAL;
      throw new Error('rate limit 429');
    });
    await assert.rejects(() => mgr1.processMessage('Snow at 456 Broadway'), /429/);
    assert.deepEqual(mgr1.getState().messages, []);
    assert.equal(mgr1.getState().currentComplaint, null);
    assert.deepEqual(mgr1.getState().gatheredFields, {});

    let m = 0;
    const mgr2 = new ConversationManager(undefined, false, async () => {
      m += 1;
      if (m === 1) return CLASSIFY_SNOW_ICE_PARTIAL;
      if (m === 2) return FOLLOW_UP_LOCATION;
      if (m === 3) return JSON.stringify({ notes: 'thick ice' });
      throw new Error('503 unavailable');
    });
    await mgr2.processMessage('Snow at 456 Broadway');
    const preMessages = mgr2.getState().messages.map((msg) => ({ ...msg }));
    const preFields = { ...mgr2.getState().gatheredFields };

    await assert.rejects(() => mgr2.processMessage('thick ice on the corner'), /503/);
    assert.deepEqual(mgr2.getState().messages, preMessages);
    assert.deepEqual(mgr2.getState().gatheredFields, preFields);
  });

  it('keeps submit idempotent across mid-flight handoff and post-save failures', async () => {
    let handoffAttempts = 0;
    let browserAttempts = 0;
    const mgr = new ConversationManager(undefined, true, mockGenerate([CLASSIFY_SNOW_ICE]), {
      prepareHandoff: async (type, fields) => {
        if (++handoffAttempts === 1) throw new Error('temporary handoff failure');
        return prepareHandoff(type, fields);
      },
      openInBrowser: async () => {
        if (++browserAttempts === 1) throw new Error('browser launch error');
        return true;
      },
    });

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    await assert.rejects(() => mgr.processMessage('submit'), /temporary handoff failure/);
    assert.equal(listComplaints().length, 0);
    assert.ok(mgr.getState().awaitingConfirmation);

    await assert.rejects(() => mgr.processMessage('submit'), /browser launch error/);
    assert.equal(listComplaints().length, 1);
    assert.ok(mgr.getState().awaitingConfirmation);
    assert.ok(mgr.getState().pendingComplaintId !== null);

    const response = await mgr.processMessage('submit');
    assert.ok(response.toLowerCase().includes('ready to file'));
    assert.equal(listComplaints().length, 1);
    assert.ok(mgr.getState().awaitingSubmissionNumber);
  });

  it('keeps CLI prompt alive with friendly error when history hits a SQLite error', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), '311-voice-cli-err-'));
    try {
      mkdirSync(join(fakeHome, '.311-voice', 'complaints.db'), { recursive: true });
      const res = spawnSync(join(process.cwd(), 'node_modules', '.bin', 'tsx'), ['src/index.ts', '--no-browser'], {
        input: 'history\nquit\n',
        encoding: 'utf8',
        env: { ...process.env, HOME: fakeHome, GEMINI_API_KEY: 'test-key' },
      });
      assert.equal(res.status, 0);
      assert.match(res.stderr, /local complaint history/i);
      assert.ok(res.stdout.includes('Goodbye!'));
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

});
