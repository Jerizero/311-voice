import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

// Keep the assisted-submission geocode step offline and deterministic.
process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { ConversationManager, parseJsonResponse } from '../../src/conversation/manager.js';
import { promptLabel } from '../../src/conversation/prompt-label.js';
import { getTemplate } from '../../src/complaints/templates/index.js';
import { createComplaint, getComplaint, listComplaints, updateComplaint } from '../../src/storage/complaints.js';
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

  it('tracks both submitted and confirmed complaints with 24h NYC lookback and supports interactive selection', async () => {
    const originalFetch = globalThis.fetch;
    const urls: URL[] = [];
    const responses: unknown[][] = [
      // Ambiguous geo matches (>120m) for complaint 2 (confirmed, newer)
      [
        { unique_key: '9001', created_date: '2026-03-01T08:00:00', complaint_type: 'Pothole', status: 'Open', latitude: '40.7600', longitude: '-73.9855' },
        { unique_key: '9002', created_date: '2026-03-01T09:00:00', complaint_type: 'Street Condition', status: 'In Progress', latitude: '40.7610', longitude: '-73.9855' },
      ],
      // Ambiguous cross-street matches (2 hits) for complaint 1 (submitted)
      [
        { unique_key: '9003', created_date: '2026-03-01T09:30:00', complaint_type: 'Traffic Signal Condition', status: 'Open', incident_address: 'BROADWAY & 42 ST' },
        { unique_key: '9004', created_date: '2026-03-01T10:00:00', complaint_type: 'Street Light Condition', status: 'Closed', incident_address: 'BROADWAY & 42 ST' },
      ],
      // Refresh call for linked complaint 2 on second track run
      [{ unique_key: '9002', created_date: '2026-03-01T09:00:00', complaint_type: 'Street Condition', status: 'Closed' }],
      // Empty candidates for unlinked complaint 1 on second track run
      [],
    ];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url));
      return new Response(JSON.stringify(responses.shift() ?? []), { status: 200 });
    }) as typeof fetch;

    try {
      const c1 = createComplaint('traffic-signal', { intersection: 'Broadway and 42nd St' });
      updateComplaint(c1.id!, { status: 'submitted', borough: 'MANHATTAN', submittedAt: new Date('2026-03-01T12:00:00.000Z') });
      const c2 = createComplaint('pothole', { address: '100 Main St' });
      updateComplaint(c2.id!, { status: 'confirmed', latitude: 40.758, longitude: -73.9855, borough: 'MANHATTAN', submittedAt: new Date('2026-03-01T12:00:00.000Z') });

      const mgr = new ConversationManager(undefined, false, mockGenerate([]));
      const out = await mgr.trackComplaints();

      assert.equal(urls.length, 2);
      // 2026-03-01T12:00Z is 07:00 EST; 24h lookback -> 2026-02-28T07:00:00 to 2026-03-04T07:00:00
      assert.ok(urls[0].searchParams.get('$where')?.includes("'2026-02-28T07:00:00' and '2026-03-04T07:00:00'"));
      assert.ok(out.includes('9001') && out.includes('9002'));
      assert.equal(promptLabel(mgr.getState()), 'pick 1-2, or skip> ');

      // getState() deep-clones pendingCandidateChoices and nested candidates
      const snapshot = mgr.getState();
      snapshot.pendingCandidateChoices![0].candidates.pop();
      snapshot.pendingCandidateChoices![0].candidates[0].uniqueKey = 'mutated';
      assert.equal(mgr.getState().pendingCandidateChoices![0].candidates.length, 2);
      assert.equal(mgr.getState().pendingCandidateChoices![0].candidates[0].uniqueKey, '9001');

      // Invalid input reprompts without advancing and records the assistant reprompt in messages
      const invalid = await mgr.processMessage('9');
      assert.ok(invalid.includes('1 to 2'));
      assert.equal(mgr.getState().pendingCandidateChoices?.length, 2);
      assert.deepEqual(mgr.getState().messages.at(-1), { role: 'assistant', content: invalid });

      const invalidText = await mgr.processMessage('not-a-number');
      assert.ok(invalidText.includes('1 to 2'));
      assert.deepEqual(mgr.getState().messages.at(-1), { role: 'assistant', content: invalidText });

      // Valid pick saves nycUniqueKey/nycStatus/nycCheckedAt and advances to next complaint
      const picked = await mgr.processMessage('2');
      assert.ok(picked.includes('9002') && picked.includes('9003'));
      const saved2 = getComplaint(c2.id!)!;
      assert.equal(saved2.nycUniqueKey, '9002');
      assert.equal(saved2.nycStatus, 'In Progress');
      assert.ok(saved2.nycCheckedAt);

      // Skip leaves second queued complaint unlinked and returns to idle
      const skipped = await mgr.processMessage('skip');
      assert.ok(skipped.includes('Skipped'));
      assert.equal(getComplaint(c1.id!)!.nycUniqueKey, null);
      assert.equal(promptLabel(mgr.getState()), '> ');

      // Next track run refreshes linked complaint by unique_key
      const refreshed = await mgr.trackComplaints();
      assert.ok(urls[2].searchParams.get('$where') === "unique_key='9002'");
      assert.ok(refreshed.includes('Closed'));
      assert.equal(getComplaint(c2.id!)!.nycStatus, 'Closed');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('cancels remaining candidate selections cleanly', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify([
      { unique_key: '8001', created_date: '2026-03-01T08:00:00', complaint_type: 'Pothole', status: 'Open', latitude: '40.7600', longitude: '-73.9855' },
    ]), { status: 200 })) as typeof fetch;

    try {
      const c = createComplaint('pothole', { address: '100 Main St' });
      updateComplaint(c.id!, { status: 'confirmed', latitude: 40.758, longitude: -73.9855, submittedAt: new Date('2026-03-01T12:00:00.000Z') });

      const mgr = new ConversationManager(undefined, false, mockGenerate([]));
      await mgr.trackComplaints();
      assert.equal(promptLabel(mgr.getState()), 'pick 1-1, or skip> ');

      const cancelled = await mgr.processMessage('cancel');
      assert.ok(cancelled.toLowerCase().includes('cancelled'));
      assert.equal(promptLabel(mgr.getState()), '> ');
      assert.equal(getComplaint(c.id!)!.nycUniqueKey, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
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
