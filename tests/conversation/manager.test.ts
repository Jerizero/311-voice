import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

// Keep the assisted-submission geocode step offline and deterministic.
process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { ConversationManager, parseJsonResponse } from '../../src/conversation/manager.js';
import { promptLabel } from '../../src/conversation/prompt-label.js';
import { getTemplate } from '../../src/complaints/templates/index.js';
import { createComplaint, listComplaints, updateComplaint } from '../../src/storage/complaints.js';
import { PORTAL_URLS } from '../../src/submission/selectors.js';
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

  it('submit hands off search-mapped complaint with portal URL, search guidance, and collected fields', async () => {
    const classifyNoise = JSON.stringify({
      complaintType: 'noise-residential',
      confidence: 0.95,
      extractedFields: {
        address: '742 Evergreen Terrace',
        noiseType: 'Loud music/party',
        details: 'Started after midnight',
      },
    });
    const gen = mockGenerate([classifyNoise]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Loud party at 742 Evergreen Terrace started after midnight');
    const response = await mgr.processMessage('submit');

    assert.ok(response.includes('NYC 311 search page'), `got: ${response}`);
    assert.ok(response.includes(PORTAL_URLS['noise-residential']), `got: ${response}`);
    assert.ok(response.includes('742 Evergreen Terrace'), `got: ${response}`);
    assert.ok(response.includes('Details to enter:'), `got: ${response}`);
    assert.ok(!response.includes('- Address: 742 Evergreen Terrace'), `location should not duplicate under Details to enter: ${response}`);
    assert.ok(response.includes('Type of noise: Loud music/party'), `got: ${response}`);
    assert.ok(response.includes('Additional details: Started after midnight'), `got: ${response}`);
  });

  it('showHistory displays extracted locations and falls back to borough', () => {
    createComplaint('blocked-sidewalk', {
      location: '250 Broadway',
      obstructionType: 'Construction equipment',
    });
    createComplaint('blocked-sidewalk', {
      location: '100 West 42nd Street',
      obstructionType: 'Scaffolding',
    });
    createComplaint('blocked-sidewalk', {
      location: '5th Ave and 34th St',
      obstructionType: 'Dumpster',
    });
    const boroughOnly = createComplaint('pothole', {
      additionalDetails: 'Deep pothole near bus lane',
    });
    updateComplaint(boroughOnly.id!, { borough: 'Brooklyn' });

    const mgr = new ConversationManager(undefined, false, mockGenerate([]));
    const output = mgr.showHistory();

    assert.ok(output.includes('Location: 250 Broadway'), `got: ${output}`);
    assert.ok(output.includes('Location: 100 West 42nd Street'), `got: ${output}`);
    assert.ok(output.includes('Location: 5th Ave and 34th St'), `got: ${output}`);
    assert.ok(output.includes('Location: Brooklyn'), `got: ${output}`);
  });

  it('handleHistoryQuery filters complaints by natural-language query and handles empty matches', async () => {
    const c1 = createComplaint('blocked-sidewalk', {
      location: '250 Broadway',
      obstructionType: 'Construction equipment',
    });
    updateComplaint(c1.id!, {
      status: 'submitted',
      confirmationNumber: '311-12345678',
      borough: 'Manhattan',
    });

    const c2 = createComplaint('pothole', {
      location: '88 Flatbush Ave',
      additionalDetails: 'Deep crater in bike lane',
    });
    updateComplaint(c2.id!, {
      status: 'draft',
      borough: 'Brooklyn',
    });

    const gen = mockGenerate([
      JSON.stringify({ intent: 'history', query: 'show my Broadway complaints' }),
      JSON.stringify({ intent: 'history', query: 'Brooklyn' }),
      JSON.stringify({ intent: 'history', query: '311-12345678' }),
      JSON.stringify({ intent: 'history', query: 'bike lane' }),
      JSON.stringify({ intent: 'history', query: 'Queens' }),
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    const byLocation = await mgr.processMessage('show my Broadway complaints');
    assert.ok(byLocation.includes('250 Broadway'), `got: ${byLocation}`);
    assert.ok(!byLocation.includes('88 Flatbush Ave'), `got: ${byLocation}`);

    const byBorough = await mgr.processMessage('what did I file in Brooklyn?');
    assert.ok(byBorough.includes('88 Flatbush Ave'), `got: ${byBorough}`);
    assert.ok(!byBorough.includes('250 Broadway'), `got: ${byBorough}`);

    const bySr = await mgr.processMessage('find 311-12345678');
    assert.ok(bySr.includes('311-12345678'), `got: ${bySr}`);
    assert.ok(!bySr.includes('88 Flatbush Ave'), `got: ${bySr}`);

    const byFieldValue = await mgr.processMessage('my bike lane report');
    assert.ok(byFieldValue.includes('88 Flatbush Ave'), `got: ${byFieldValue}`);
    assert.ok(!byFieldValue.includes('250 Broadway'), `got: ${byFieldValue}`);

    const noMatches = await mgr.processMessage('show my Queens complaints');
    assert.ok(noMatches.includes('Queens'), `got: ${noMatches}`);
    assert.ok(noMatches.includes('history'), `got: ${noMatches}`);
  });

  it('handleHistoryQuery shows full unfiltered list for generic phrasings and missing query', async () => {
    createComplaint('blocked-sidewalk', { location: '250 Broadway', obstructionType: 'Construction equipment' });
    createComplaint('pothole', { location: '88 Flatbush Ave', additionalDetails: 'Deep crater in bike lane' });

    const cases = [
      { msg: 'what have I filed?', res: { intent: 'history', query: 'what have I filed?' } },
      { msg: 'show my complaint history please', res: { intent: 'history', query: 'show my complaint history please' } },
      { msg: "list everything I've reported", res: { intent: 'history', query: "list everything I've reported" } },
      { msg: 'history', res: { intent: 'history', query: '' } },
      { msg: 'my complaints', res: { intent: 'history' } },
    ];
    const mgr = new ConversationManager(undefined, false, mockGenerate(cases.map((c) => JSON.stringify(c.res))));

    for (const { msg } of cases) {
      const output = await mgr.processMessage(msg);
      assert.ok(output.includes('Your recent complaints:'), `expected unfiltered list for "${msg}", got: ${output}`);
      assert.ok(output.includes('250 Broadway') && output.includes('88 Flatbush Ave'), `got: ${output}`);
    }
  });

  it('showHistory uses word-boundary matching so short terms do not match substrings', () => {
    createComplaint('blocked-sidewalk', { location: '250 Broadway', obstructionType: 'Construction equipment' });
    createComplaint('blocked-sidewalk', { location: '5th Ave and 34th St', obstructionType: 'Dumpster' });

    const output = new ConversationManager(undefined, false, mockGenerate([])).showHistory('st');
    assert.ok(output.includes('5th Ave and 34th St'), `got: ${output}`);
    assert.ok(!output.includes('250 Broadway'), `should not match "st" inside "Construction": ${output}`);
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

});
