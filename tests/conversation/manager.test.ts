import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

// Keep the assisted-submission geocode step offline and deterministic.
process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { ConversationManager, parseJsonResponse } from '../../src/conversation/manager.js';
import { listComplaints } from '../../src/storage/complaints.js';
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

  it('cancels during classifyAndStart, resets state, and leaves messages empty', async () => {
    const gen = mockGenerate([JSON.stringify({ intent: 'cancel' })]);
    const mgr = new ConversationManager(undefined, false, gen);

    const response = await mgr.processMessage('never mind');
    assert.equal(response, 'Okay, cancelled. What would you like to do?');
    assert.deepEqual(mgr.getState(), {
      currentComplaint: null,
      gatheredFields: {},
      messages: [],
      awaitingConfirmation: false,
      awaitingSubmissionNumber: false,
      pendingComplaintId: null,
    });
  });

  it('cancels during continueGathering, resets state, and leaves messages empty', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Snow at 456 Broadway');
    assert.equal(mgr.getState().currentComplaint?.type, 'snow-ice');

    const response = await mgr.processMessage('cancel');
    assert.equal(response, 'Okay, cancelled. What would you like to do?');
    assert.deepEqual(mgr.getState(), {
      currentComplaint: null,
      gatheredFields: {},
      messages: [],
      awaitingConfirmation: false,
      awaitingSubmissionNumber: false,
      pendingComplaintId: null,
    });
  });

  it('cancels during handleConfirmationResponse, resets state, and leaves messages empty', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    assert.equal(mgr.getState().awaitingConfirmation, true);

    const response = await mgr.processMessage('no');
    assert.equal(response, 'Okay, cancelled. What would you like to do?');
    assert.deepEqual(mgr.getState(), {
      currentComplaint: null,
      gatheredFields: {},
      messages: [],
      awaitingConfirmation: false,
      awaitingSubmissionNumber: false,
      pendingComplaintId: null,
    });
  });

  it('dispatches history intent directly to showHistory', async () => {
    const gen = mockGenerate([JSON.stringify({ intent: 'history', query: 'recent' })]);
    const mgr = new ConversationManager(undefined, false, gen);

    const response = await mgr.processMessage('show my history');
    assert.equal(response, mgr.showHistory());
    assert.equal(response, "You haven't started any complaints yet.");
    assert.deepEqual(mgr.getState().messages, [{ role: 'user', content: 'show my history' }]);
  });

  it('logs assistant reply for clarification and leaves malformed parse unlogged', async () => {
    const gen = mockGenerate([
      MALFORMED_RESPONSE,
      JSON.stringify({ needsClarification: true, clarificationQuestion: 'Which intersection?' }),
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('something broken');
    assert.deepEqual(mgr.getState().messages, [{ role: 'user', content: 'something broken' }]);

    const response = await mgr.processMessage('traffic light is out');
    assert.equal(response, 'Which intersection?');
    assert.deepEqual(mgr.getState().messages.at(-1), {
      role: 'assistant',
      content: 'Which intersection?',
    });
  });

  it('logs assistant reply on confirmation edit', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    const response = await mgr.processMessage('edit');

    assert.equal(response, 'What would you like to change?');
    assert.equal(mgr.getState().awaitingConfirmation, false);
    assert.deepEqual(mgr.getState().messages.at(-1), {
      role: 'assistant',
      content: 'What would you like to change?',
    });
  });

  it('logs assistant draft reply after reset on post-handoff cancel and leaves invalid SR unlogged', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    await mgr.processMessage('submit');

    const badSrResponse = await mgr.processMessage('not an sr number');
    assert.ok(badSrResponse.includes("didn't catch an SR number"));
    assert.deepEqual(mgr.getState().messages.at(-1), { role: 'user', content: 'not an sr number' });

    const cancelResponse = await mgr.processMessage('cancel');
    assert.ok(cancelResponse.includes('saved as a draft'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);
    assert.equal(mgr.getState().pendingComplaintId, null);
    assert.deepEqual(mgr.getState().messages, [{ role: 'assistant', content: cancelResponse }]);
  });

});
