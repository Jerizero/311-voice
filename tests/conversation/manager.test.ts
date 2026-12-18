import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

// Keep the assisted-submission geocode step offline and deterministic.
process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { ConversationManager, parseJsonResponse } from '../../src/conversation/manager.js';
import { promptLabel } from '../../src/conversation/prompt-label.js';
import { getTemplate } from '../../src/complaints/templates/index.js';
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

  it('rejects unknown complaintType without mutating state or crashing promptLabel', async () => {
    const gen = mockGenerate([
      JSON.stringify({
        complaintType: 'alien-invasion',
        confidence: 0.95,
        extractedFields: { address: '123 Main Street' },
      }),
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    const response = await mgr.processMessage('something weird happened');
    assert.ok(response.includes('I can help you file these types of complaints:'), `got: ${response}`);
    assert.equal(mgr.getState().currentComplaint, null);
    assert.deepEqual(mgr.getState().gatheredFields, {});
    assert.equal(mgr.getState().awaitingConfirmation, false);
    assert.equal(promptLabel(mgr.getState()), '> ');
  });

  it('rejects prototype property names as complaintType', async () => {
    for (const protoKey of ['constructor', 'toString']) {
      const gen = mockGenerate([
        JSON.stringify({
          complaintType: protoKey,
          confidence: 0.99,
          extractedFields: { address: '123 Main Street' },
        }),
      ]);
      const mgr = new ConversationManager(undefined, false, gen);

      const response = await mgr.processMessage('test prototype key');
      assert.ok(response.includes('I can help you file these types of complaints:'), `got: ${response}`);
      assert.equal(mgr.getState().currentComplaint, null);
      assert.deepEqual(mgr.getState().gatheredFields, {});
      assert.equal(promptLabel(mgr.getState()), '> ');
    }
  });

  it('rejects blank and whitespace-only required strings during classification', async () => {
    const gen = mockGenerate([
      JSON.stringify({
        complaintType: 'snow-ice',
        confidence: 0.95,
        extractedFields: {
          address: '123 Main Street',
          locationType: '   ',
        },
      }),
      FOLLOW_UP_LOCATION,
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    const response = await mgr.processMessage('snow at 123 Main Street');
    assert.equal(response, FOLLOW_UP_LOCATION);
    assert.equal(mgr.getState().currentComplaint?.type, 'snow-ice');
    assert.equal(mgr.getState().awaitingConfirmation, false);
    assert.deepEqual(mgr.getState().gatheredFields, { address: '123 Main Street' });
  });

  it('ignores blank, null, and non-object extracted payloads during follow-up without overwriting valid fields', async () => {
    const gen = mockGenerate([
      CLASSIFY_SNOW_ICE_PARTIAL,
      FOLLOW_UP_LOCATION,
      JSON.stringify({ address: '   ', locationType: '' }),
      FOLLOW_UP_LOCATION,
      JSON.stringify(['not', 'an', 'object']),
      FOLLOW_UP_LOCATION,
      JSON.stringify({ address: null, locationType: 'Sidewalk' }),
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Snow at 456 Broadway');
    assert.deepEqual(mgr.getState().gatheredFields, { address: '456 Broadway' });
    assert.equal(mgr.getState().awaitingConfirmation, false);

    // Blank strings must not overwrite address or satisfy locationType
    await mgr.processMessage('not sure');
    assert.deepEqual(mgr.getState().gatheredFields, { address: '456 Broadway' });
    assert.equal(mgr.getState().awaitingConfirmation, false);

    // Non-object JSON payload must not crash or clear gathered fields
    await mgr.processMessage('still not sure');
    assert.deepEqual(mgr.getState().gatheredFields, { address: '456 Broadway' });
    assert.equal(mgr.getState().awaitingConfirmation, false);

    // Null address must not overwrite existing address, while valid locationType completes the draft
    await mgr.processMessage('it is on the sidewalk');
    assert.deepEqual(mgr.getState().gatheredFields, {
      address: '456 Broadway',
      locationType: 'Sidewalk',
    });
    assert.equal(mgr.getState().awaitingConfirmation, true);
  });

  it('preserves boolean false field values and accepts them in required-field completeness checks', async () => {
    const gen = mockGenerate([
      JSON.stringify({
        complaintType: 'heat-hot-water',
        confidence: 0.95,
        extractedFields: {
          buildingAddress: '789 Park Ave',
          apartmentNumber: '4B',
          issueType: 'Heat',
          scope: 'My apartment only',
          landlordContacted: false,
        },
      }),
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('No heat in apt 4B at 789 Park Ave, have not contacted landlord');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.equal(mgr.getState().gatheredFields.landlordContacted, false);

    // Also verify a required boolean field set to false passes hasAllRequiredFields
    const snowTemplate = getTemplate('snow-ice');
    snowTemplate.requiredFields.push({
      name: 'isCorner',
      label: 'Corner lot',
      required: true,
      type: 'boolean',
    });
    try {
      const genBool = mockGenerate([
        JSON.stringify({
          complaintType: 'snow-ice',
          confidence: 0.95,
          extractedFields: {
            address: '123 Main Street',
            locationType: 'Sidewalk',
            isCorner: false,
          },
        }),
      ]);
      const mgrBool = new ConversationManager(undefined, false, genBool);
      await mgrBool.processMessage('Ice on sidewalk at 123 Main Street, not a corner');
      assert.equal(mgrBool.getState().awaitingConfirmation, true);
      assert.equal(mgrBool.getState().gatheredFields.isCorner, false);
    } finally {
      snowTemplate.requiredFields.pop();
    }
  });

  it('throws when constructed without generateFn and no API key is available', () => {
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevGoogleKey = process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    try {
      assert.throws(
        () => new ConversationManager(undefined, false),
        /GEMINI_API_KEY or GOOGLE_API_KEY environment variable required/,
      );
    } finally {
      if (prevGeminiKey !== undefined) process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevGoogleKey !== undefined) process.env.GOOGLE_API_KEY = prevGoogleKey;
    }
  });

  it('constructs with an explicit API key without generateFn', () => {
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevGoogleKey = process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    try {
      const mgr = new ConversationManager('test-api-key', false);
      assert.equal(mgr.getState().currentComplaint, null);
    } finally {
      if (prevGeminiKey !== undefined) process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevGoogleKey !== undefined) process.env.GOOGLE_API_KEY = prevGoogleKey;
    }
  });

  it('falls back gracefully when the model returns an empty string', async () => {
    const classifyGen = mockGenerate(['']);
    const classifyMgr = new ConversationManager(undefined, false, classifyGen);
    const classifyResponse = await classifyMgr.processMessage('ice on sidewalk');
    assert.ok(classifyResponse.includes("couldn't understand"));

    const followUpGen = mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, '']);
    const followUpMgr = new ConversationManager(undefined, false, followUpGen);
    const followUpResponse = await followUpMgr.processMessage('Snow at 456 Broadway');
    assert.equal(followUpResponse, 'Could you provide more details?');
  });

});
