import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

// Keep the assisted-submission geocode step offline and deterministic.
process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { ConversationManager, parseJsonResponse } from '../../src/conversation/manager.js';
import { promptLabel } from '../../src/conversation/prompt-label.js';
import { getTemplate } from '../../src/complaints/templates/index.js';
import { createComplaint, getComplaint, listComplaints, updateComplaint } from '../../src/storage/complaints.js';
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

  it('confirmation summary copy aligns with yes / edit / cancel prompt', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE]);
    const mgr = new ConversationManager(undefined, false, gen);

    const summary = await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    assert.ok(mgr.getState().awaitingConfirmation);
    assert.ok(summary.includes('"yes"'), `expected "yes" in summary: ${summary}`);
    assert.ok(summary.includes('"edit"'), `expected "edit" in summary: ${summary}`);
    assert.ok(summary.includes('"cancel"'), `expected "cancel" in summary: ${summary}`);
  });

  it('yes at confirmation hands off and awaits an SR number', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    assert.ok(mgr.getState().awaitingConfirmation);

    const response = await mgr.processMessage('yes');
    assert.ok(response.toLowerCase().includes('ready to file'), `got: ${response}`);
    assert.ok(mgr.getState().awaitingSubmissionNumber);
    assert.ok(mgr.getState().pendingComplaintId !== null);
  });

  it('applies a valid edit and re-displays the updated confirmation summary', async () => {
    const gen = mockGenerate([
      CLASSIFY_SNOW_ICE,
      JSON.stringify({ address: '789 Oak Ave' }),
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    const editPrompt = await mgr.processMessage('edit');
    assert.equal(mgr.getState().awaitingConfirmation, false);
    assert.ok(editPrompt.toLowerCase().includes('change'));

    const updated = await mgr.processMessage('Actually it is 789 Oak Ave');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.equal(mgr.getState().gatheredFields.address, '789 Oak Ave');
    assert.ok(updated.includes('789 Oak Ave'), `got: ${updated}`);
    assert.ok(updated.includes('"yes"'), `got: ${updated}`);
  });

  it('allows confirming with yes directly after typing edit', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    await mgr.processMessage('edit');
    assert.equal(mgr.getState().awaitingConfirmation, false);

    const response = await mgr.processMessage('yes');
    assert.ok(response.toLowerCase().includes('ready to file'), `got: ${response}`);
    assert.ok(mgr.getState().awaitingSubmissionNumber);
    assert.ok(mgr.getState().pendingComplaintId !== null);
  });

  it('reports no change on empty JSON edit and returns to confirmation so yes still submits', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE, '{}']);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    await mgr.processMessage('edit');

    const response = await mgr.processMessage('looks good');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.ok(response.toLowerCase().includes('no details were changed'), `got: ${response}`);
    assert.ok(response.includes('Address or intersection'), `got: ${response}`);
    assert.ok(response.includes('Location type'), `got: ${response}`);
    assert.ok(response.includes('"yes"'), `got: ${response}`);
    assert.ok(response.includes('"cancel"'), `got: ${response}`);
    const lastMessage = mgr.getState().messages.at(-1);
    assert.deepEqual(lastMessage, { role: 'assistant', content: response });

    const submitResp = await mgr.processMessage('yes');
    assert.ok(submitResp.toLowerCase().includes('ready to file'), `got: ${submitResp}`);
    assert.ok(mgr.getState().awaitingSubmissionNumber);
  });

  it('reports no change on malformed edit response and restores confirmation', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE, MALFORMED_RESPONSE]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    await mgr.processMessage('edit');

    const response = await mgr.processMessage('change something');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.ok(response.toLowerCase().includes('no details were changed'), `got: ${response}`);
    assert.ok(response.includes('Address or intersection'), `got: ${response}`);
    assert.ok(response.includes('"yes"'), `got: ${response}`);
    assert.ok(response.includes('"cancel"'), `got: ${response}`);
    assert.deepEqual(mgr.getState().messages.at(-1), { role: 'assistant', content: response });
  });

  it('reports no change when edit extracts only unknown keys or identical values', async () => {
    const gen = mockGenerate([
      CLASSIFY_SNOW_ICE,
      JSON.stringify({ unknownField: 'ignored' }),
      JSON.stringify({ address: '123 Main Street', locationType: 'Sidewalk' }),
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    await mgr.processMessage('edit');

    const unknownResp = await mgr.processMessage('something unrelated');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.ok(unknownResp.toLowerCase().includes('no details were changed'), `got: ${unknownResp}`);
    assert.equal(mgr.getState().gatheredFields.unknownField, undefined);

    const sameResp = await mgr.processMessage('keep it 123 Main Street on the Sidewalk');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.ok(sameResp.toLowerCase().includes('no details were changed'), `got: ${sameResp}`);
    assert.ok(sameResp.includes('Address or intersection'), `got: ${sameResp}`);
  });

  it('reports no change on a free-form message at confirmation and still allows yes to submit', async () => {
    const gen = mockGenerate([CLASSIFY_SNOW_ICE, '{}']);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    assert.equal(mgr.getState().awaitingConfirmation, true);

    const response = await mgr.processMessage('wait a second');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.ok(response.toLowerCase().includes('no details were changed'), `got: ${response}`);
    assert.ok(response.includes('Address or intersection'), `got: ${response}`);
    assert.ok(response.includes('"yes"'), `got: ${response}`);
    assert.ok(response.includes('"cancel"'), `got: ${response}`);
    assert.deepEqual(mgr.getState().messages.at(-1), { role: 'assistant', content: response });

    const submitResp = await mgr.processMessage('yes');
    assert.ok(submitResp.toLowerCase().includes('ready to file'), `got: ${submitResp}`);
    assert.ok(mgr.getState().awaitingSubmissionNumber);
  });

  it('allows clearing a set optional field with null while ignoring null on required or unset fields', async () => {
    const gen = mockGenerate([
      JSON.stringify({
        complaintType: 'snow-ice',
        confidence: 0.95,
        extractedFields: {
          address: '123 Main Street',
          locationType: 'Sidewalk',
          extendedArea: 'Two blocks',
        },
        needsClarification: false,
      }),
      JSON.stringify({ extendedArea: null }),
      JSON.stringify({ address: null, extendedArea: null }),
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    const initial = await mgr.processMessage('Ice on sidewalk at 123 Main Street for two blocks');
    assert.ok(initial.includes('Two blocks'));

    await mgr.processMessage('edit');
    const cleared = await mgr.processMessage('remove the extended area');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.equal(mgr.getState().gatheredFields.extendedArea, undefined);
    assert.ok(!cleared.includes('Two blocks'), `expected cleared optional field: ${cleared}`);
    assert.ok(!cleared.toLowerCase().includes('no details were changed'), `got: ${cleared}`);

    await mgr.processMessage('edit');
    const ignored = await mgr.processMessage('clear address and extended area');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.equal(mgr.getState().gatheredFields.address, '123 Main Street');
    assert.ok(ignored.toLowerCase().includes('no details were changed'), `got: ${ignored}`);
  });

  it('accepts booleans only for boolean-typed fields', async () => {
    const gen = mockGenerate([
      JSON.stringify({
        complaintType: 'heat-hot-water',
        confidence: 0.95,
        extractedFields: {
          buildingAddress: '100 First Ave',
          apartmentNumber: '3B',
          issueType: 'Heat',
          scope: 'My apartment only',
        },
        needsClarification: false,
      }),
      JSON.stringify({ buildingAddress: true }),
      JSON.stringify({ landlordContacted: true }),
    ]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('No heat in apt 3B at 100 First Ave');
    await mgr.processMessage('edit');

    const badType = await mgr.processMessage('set building address to true');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.equal(mgr.getState().gatheredFields.buildingAddress, '100 First Ave');
    assert.ok(badType.toLowerCase().includes('no details were changed'), `got: ${badType}`);

    const goodType = await mgr.processMessage('I already contacted my landlord');
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.equal(mgr.getState().gatheredFields.landlordContacted, true);
    assert.ok(!goodType.toLowerCase().includes('no details were changed'), `got: ${goodType}`);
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

  it('passes template complaintTypes, rejects mismatched types within 120m, and links matching types', async () => {
    const originalFetch = globalThis.fetch;
    const urls: URL[] = [];
    const responses: unknown[][] = [
      // Mismatched type only ~10m away must NOT auto-link
      [{
        unique_key: '7001',
        created_date: '2026-03-01T12:30:00',
        complaint_type: 'Noise - Residential',
        status: 'Open',
        latitude: '40.75805',
        longitude: '-73.9855',
      }],
      // Case-insensitive matching type ~15m away MUST auto-link
      [{
        unique_key: '7002',
        created_date: '2026-03-01T12:45:00',
        complaint_type: 'street condition',
        status: 'In Progress',
        latitude: '40.7581',
        longitude: '-73.9855',
      }],
    ];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url));
      return new Response(JSON.stringify(responses.shift() ?? []), { status: 200 });
    }) as typeof fetch;

    try {
      const c = createComplaint('pothole', { location: '100 Main St', surface: 'Street/roadway' });
      updateComplaint(c.id!, {
        status: 'submitted',
        latitude: 40.758,
        longitude: -73.9855,
        borough: 'MANHATTAN',
        submittedAt: new Date('2026-03-01T12:00:00.000Z'),
      });

      const mgr = new ConversationManager(undefined, false, mockGenerate([]));
      const firstOut = await mgr.trackComplaints();
      assert.equal(urls.length, 1);
      const where = urls[0].searchParams.get('$where') ?? '';
      assert.ok(where.includes("complaint_type in ('Street Condition', 'Pothole')"), `got: ${where}`);
      assert.ok(where.includes('latitude between'), `expected bbox in: ${where}`);
      assert.ok(firstOut.includes('no confident match'), `got: ${firstOut}`);
      assert.equal(getComplaint(c.id!)!.nycUniqueKey, null);

      const secondOut = await mgr.trackComplaints();
      assert.ok(secondOut.includes('In Progress'), `got: ${secondOut}`);
      assert.equal(getComplaint(c.id!)!.nycUniqueKey, '7002');
      assert.equal(getComplaint(c.id!)!.nycStatus, 'In Progress');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('unlinkComplaint validates IDs and resets a linked complaint so track searches again', async () => {
    const originalFetch = globalThis.fetch;
    const urls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url));
      return new Response(JSON.stringify([{
        unique_key: '8002',
        created_date: '2026-03-01T13:00:00',
        complaint_type: 'HEAT/HOT WATER',
        status: 'Open',
        latitude: '40.75805',
        longitude: '-73.9855',
      }]), { status: 200 });
    }) as typeof fetch;

    try {
      const mgr = new ConversationManager(undefined, false, mockGenerate([]));
      assert.ok(mgr.unlinkComplaint(999).includes('not found'));

      const c = createComplaint('heat-hot-water', {
        buildingAddress: '100 Main St',
        apartmentNumber: '2A',
        issueType: 'Heat',
        scope: 'My apartment only',
      });
      updateComplaint(c.id!, {
        status: 'submitted',
        latitude: 40.758,
        longitude: -73.9855,
        borough: 'MANHATTAN',
        submittedAt: new Date('2026-03-01T12:00:00.000Z'),
      });
      assert.ok(mgr.unlinkComplaint(c.id!).includes('not linked'));

      updateComplaint(c.id!, {
        nycUniqueKey: '8001',
        nycStatus: 'Closed',
        nycCheckedAt: new Date('2026-03-01T12:30:00.000Z'),
      });
      const unlinkMsg = mgr.unlinkComplaint(c.id!);
      assert.ok(unlinkMsg.includes('Unlinked') && unlinkMsg.includes('8001'));
      const afterUnlink = getComplaint(c.id!)!;
      assert.equal(afterUnlink.nycUniqueKey, null);
      assert.equal(afterUnlink.nycStatus, null);
      assert.equal(afterUnlink.nycCheckedAt, null);

      await mgr.trackComplaints();
      assert.equal(urls.length, 1);
      const where = urls[0].searchParams.get('$where') ?? '';
      assert.ok(!where.includes("unique_key='8001'"), `expected fresh search, got: ${where}`);
      assert.ok(where.includes("complaint_type in ('HEAT/HOT WATER')"), `got: ${where}`);
      assert.equal(getComplaint(c.id!)!.nycUniqueKey, '8002');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

});
