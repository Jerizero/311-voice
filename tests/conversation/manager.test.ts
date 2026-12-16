import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

// Keep the assisted-submission geocode step offline and deterministic.
process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { ConversationManager, parseJsonResponse } from '../../src/conversation/manager.js';
import { buildClassificationPrompt, buildExtractionPrompt } from '../../src/conversation/prompts.js';
import { getTemplate } from '../../src/complaints/templates/index.js';
import { createComplaint, listComplaints } from '../../src/storage/complaints.js';
import {
  mockGenerate,
  CLASSIFY_SNOW_ICE,
  CLASSIFY_SNOW_ICE_PARTIAL,
  CLASSIFY_TRACK,
  CLASSIFY_HISTORY,
  CLASSIFY_POTHOLE_PARTIAL,
  EXTRACT_LOCATION_TYPE,
  EXTRACT_CANCEL,
  EXTRACT_SWITCH_POTHOLE,
  EXTRACT_SWITCH_POTHOLE_COMPLETE,
  EXTRACT_SWITCH_MISSING_TYPE,
  FOLLOW_UP_LOCATION,
  FOLLOW_UP_POTHOLE_SURFACE,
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

  it('routes natural-language track and history intents to trackComplaints and showHistory', async () => {
    const trackMgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_TRACK]));
    let trackCalls = 0;
    trackMgr.trackComplaints = async () => { trackCalls++; return 'Checking NYC Open Data...\n#1 Pothole: Open'; };
    const trackRes = await trackMgr.processMessage('did NYC update my filed complaint?');
    assert.equal(trackCalls, 1);
    assert.ok(trackRes.includes('Checking NYC Open Data'));

    createComplaint('pothole', { location: '5th Ave', surface: 'Street/roadway' });
    const histMgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_HISTORY]));
    const histRes = await histMgr.processMessage('show my past complaints');
    assert.ok(histRes.includes('Your recent complaints') && histRes.includes('Pothole'));
  });

  it('cancels continueGathering locally on common phrases and on LLM intent cancel', async () => {
    for (const phrase of ['  forget it  ', 'stop', 'abort', 'start over']) {
      const mgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION]));
      await mgr.processMessage('Snow at 456 Broadway');
      const res = await mgr.processMessage(phrase);
      assert.ok(res.toLowerCase().includes('cancelled'));
      assert.equal(mgr.getState().currentComplaint, null);
    }

    const mgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION, EXTRACT_CANCEL]));
    await mgr.processMessage('Snow at 456 Broadway');
    const res = await mgr.processMessage('actually stop this report');
    assert.ok(res.toLowerCase().includes('cancelled'));
    assert.equal(mgr.getState().currentComplaint, null);
  });

  it('switches complaint type mid-flow (partial, complete, and missing-type fallback)', async () => {
    const promptsSeen: string[] = [];
    const baseGen = mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION, EXTRACT_SWITCH_POTHOLE, FOLLOW_UP_POTHOLE_SURFACE]);
    const partialMgr = new ConversationManager(undefined, false, async (p) => { promptsSeen.push(p); return baseGen(p); });
    await partialMgr.processMessage('Snow at 456 Broadway');
    const partialRes = await partialMgr.processMessage('actually this is a pothole on 5th Ave');
    assert.equal(partialMgr.getState().currentComplaint?.type, 'pothole');
    assert.deepEqual(partialMgr.getState().gatheredFields, { location: '5th Ave' });
    assert.equal(partialRes, FOLLOW_UP_POTHOLE_SURFACE);
    const stillNeeded = promptsSeen[3].split('Still needed (required):')[1].split('Optional information:')[0];
    assert.ok(stillNeeded.includes('Where') && !stillNeeded.includes('Street location or intersection'));

    const completeMgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION, EXTRACT_SWITCH_POTHOLE_COMPLETE]));
    await completeMgr.processMessage('Snow at 456 Broadway');
    await completeMgr.processMessage('actually a pothole in the roadway on 5th Ave');
    assert.equal(completeMgr.getState().currentComplaint?.type, 'pothole');
    assert.equal(completeMgr.getState().awaitingConfirmation, true);

    const fallbackMgr = new ConversationManager(undefined, false, mockGenerate([
      CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION, EXTRACT_SWITCH_MISSING_TYPE, CLASSIFY_POTHOLE_PARTIAL, FOLLOW_UP_POTHOLE_SURFACE,
    ]));
    await fallbackMgr.processMessage('Snow at 456 Broadway');
    const fallbackRes = await fallbackMgr.processMessage('actually it is a pothole on 5th Ave');
    assert.equal(fallbackMgr.getState().currentComplaint?.type, 'pothole');
    assert.deepEqual(fallbackMgr.getState().gatheredFields, { location: '5th Ave' });
    assert.equal(fallbackRes, FOLLOW_UP_POTHOLE_SURFACE);
  });

  it('prompts expose track, cancel, and switch intents', () => {
    const classifyPrompt = buildClassificationPrompt('check my status', []);
    assert.ok(classifyPrompt.includes('"intent": "track"') && classifyPrompt.includes('"intent": "history"'));
    const extractPrompt = buildExtractionPrompt(getTemplate('snow-ice'), 'forget it', {});
    assert.ok(extractPrompt.includes('"intent": "cancel"') && extractPrompt.includes('"intent": "switch"'));
  });

});
