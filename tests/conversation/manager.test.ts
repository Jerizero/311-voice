import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

// Keep the assisted-submission geocode step offline and deterministic.
process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import {
  ConversationManager,
  parseJsonResponse,
  parseComplaintId,
  parseDraftCommand,
} from '../../src/conversation/manager.js';
import { promptLabel } from '../../src/conversation/prompt-label.js';
import { getTemplate } from '../../src/complaints/templates/index.js';
import {
  createComplaint,
  getComplaint,
  listComplaints,
  updateComplaint,
} from '../../src/storage/complaints.js';
import { PORTAL_URLS } from '../../src/submission/selectors.js';
import { prepareHandoff } from '../../src/submission/assisted.js';
import { formatUserError } from '../../src/utils/errors.js';
import {
  mockGenerate,
  CLASSIFY_SNOW_ICE,
  CLASSIFY_SNOW_ICE_PARTIAL,
  CLASSIFY_TRACK,
  CLASSIFY_HISTORY,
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
    assert.ok(response.includes(`resume ${drafts[0].id}`));
    assert.ok(response.includes(`log ${drafts[0].id}`));
    assert.ok(response.includes(`delete ${drafts[0].id}`));
  });

  it('parseComplaintId accepts bare and #-prefixed positive IDs and rejects invalid values', () => {
    assert.equal(parseComplaintId('3'), 3);
    assert.equal(parseComplaintId('#3'), 3);
    assert.equal(parseComplaintId('  #42 '), 42);
    assert.equal(parseComplaintId('0'), null);
    assert.equal(parseComplaintId('#0'), null);
    assert.equal(parseComplaintId('-5'), null);
    assert.equal(parseComplaintId('abc'), null);
    assert.equal(parseComplaintId('#'), null);
    assert.equal(parseComplaintId('3abc'), null);
  });

  it('resumeDraft reopens a saved draft and pasting an SR number marks it submitted', async () => {
    const draft = createComplaint('snow-ice', {
      address: '123 Main Street',
      locationType: 'Sidewalk',
    });
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));

    const resumed = await mgr.resumeDraft(draft.id!);
    assert.ok(resumed.toLowerCase().includes('ready to file'), `got: ${resumed}`);
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);

    const logged = await mgr.processMessage('311-27497400');
    assert.ok(logged.includes('311-27497400'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);

    const updated = getComplaint(draft.id!);
    assert.equal(updated?.status, 'submitted');
    assert.equal(updated?.confirmationNumber, '311-27497400');
    assert.ok(updated?.submittedAt instanceof Date);
    assert.equal(listComplaints({ status: 'submitted' }).length, 1);
  });

  it('resumeDraft without an ID resumes the sole draft, lists multiple drafts, or reports none', async () => {
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));

    const empty = await mgr.resumeDraft();
    assert.ok(empty.toLowerCase().includes('no saved drafts'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);

    const first = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const single = await mgr.resumeDraft();
    assert.ok(single.toLowerCase().includes('ready to file'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, first.id);

    mgr.reset();
    const second = createComplaint('pothole', { address: '456 Broadway' });
    const multi = await mgr.resumeDraft();
    assert.ok(multi.includes(`#${first.id}`));
    assert.ok(multi.includes(`#${second.id}`));
    assert.ok(multi.includes('resume <id>'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);
  });

  it('resumeDraft rejects unknown and already-filed IDs without mutating state', async () => {
    const filed = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    updateComplaint(filed.id!, {
      status: 'submitted',
      confirmationNumber: '311-11111111',
      submittedAt: new Date(),
    });
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));

    const missing = await mgr.resumeDraft(999);
    assert.ok(missing.toLowerCase().includes('not found'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);

    const alreadyFiled = await mgr.resumeDraft(filed.id!);
    assert.ok(alreadyFiled.toLowerCase().includes('already filed'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);
  });

  it('logDraftSubmission attaches an SR number and rejects unknown, filed, or invalid inputs', () => {
    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const confirmed = createComplaint('pothole', { address: '456 Broadway' });
    updateComplaint(confirmed.id!, {
      status: 'confirmed',
      confirmationNumber: '311-22222222',
      submittedAt: new Date(),
    });
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));

    const unknown = mgr.logDraftSubmission(999, '311-27497400');
    assert.ok(unknown.toLowerCase().includes('not found'));

    const invalidSr = mgr.logDraftSubmission(draft.id!, 'not-an-sr');
    assert.ok(invalidSr.toLowerCase().includes('invalid sr'));
    assert.equal(getComplaint(draft.id!)?.status, 'draft');
    assert.equal(getComplaint(draft.id!)?.confirmationNumber, null);

    const alreadyConfirmed = mgr.logDraftSubmission(confirmed.id!, '311-99999999');
    assert.ok(alreadyConfirmed.toLowerCase().includes('already filed'));
    assert.equal(getComplaint(confirmed.id!)?.confirmationNumber, '311-22222222');

    const ok = mgr.logDraftSubmission(draft.id!, '311-27497400');
    assert.ok(ok.includes('311-27497400'));
    assert.ok(ok.includes('track'));

    const updated = getComplaint(draft.id!);
    assert.equal(updated?.status, 'submitted');
    assert.equal(updated?.confirmationNumber, '311-27497400');
    assert.ok(updated?.submittedAt instanceof Date);

    const alreadySubmitted = mgr.logDraftSubmission(draft.id!, '311-88888888');
    assert.ok(alreadySubmitted.toLowerCase().includes('already filed'));
    assert.equal(getComplaint(draft.id!)?.confirmationNumber, '311-27497400');
  });

  it('deleteDraft removes drafts and refuses to delete filed or unknown complaints', () => {
    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const submitted = createComplaint('pothole', { address: '456 Broadway' });
    updateComplaint(submitted.id!, {
      status: 'submitted',
      confirmationNumber: '311-33333333',
      submittedAt: new Date(),
    });
    const confirmed = createComplaint('graffiti', { address: '789 5th Ave' });
    updateComplaint(confirmed.id!, {
      status: 'confirmed',
      confirmationNumber: '311-44444444',
      submittedAt: new Date(),
    });
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));

    assert.ok(mgr.deleteDraft(999).toLowerCase().includes('not found'));

    const refuseSubmitted = mgr.deleteDraft(submitted.id!);
    assert.ok(refuseSubmitted.toLowerCase().includes('cannot delete'));
    assert.ok(getComplaint(submitted.id!) !== null);

    const refuseConfirmed = mgr.deleteDraft(confirmed.id!);
    assert.ok(refuseConfirmed.toLowerCase().includes('cannot delete'));
    assert.ok(getComplaint(confirmed.id!) !== null);

    const deleted = mgr.deleteDraft(draft.id!);
    assert.ok(deleted.toLowerCase().includes('deleted draft'));
    assert.equal(getComplaint(draft.id!), null);
  });

  it('showHistory displays draft command hints only when drafts are present', () => {
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));

    const filed = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    updateComplaint(filed.id!, {
      status: 'submitted',
      confirmationNumber: '311-55555555',
      submittedAt: new Date(),
    });
    const filedOnly = mgr.showHistory();
    assert.ok(!filedOnly.includes('resume <id>'));

    createComplaint('pothole', { address: '456 Broadway' });
    const withDraft = mgr.showHistory();
    assert.ok(withDraft.includes('resume <id>'));
    assert.ok(withDraft.includes('log <id> <SR>'));
    assert.ok(withDraft.includes('delete <id>'));
  });

  it('parseDraftCommand matches valid draft commands and lets free text fall through', () => {
    assert.deepEqual(parseDraftCommand('resume'), { type: 'resume' });
    assert.deepEqual(parseDraftCommand('RESUME #3'), { type: 'resume', id: 3 });
    assert.deepEqual(parseDraftCommand('delete 4'), { type: 'delete', id: 4 });
    assert.deepEqual(parseDraftCommand('log #3 311-27497400'), {
      type: 'log',
      id: 3,
      srInput: '311-27497400',
    });
    assert.deepEqual(parseDraftCommand('log 3 27497400'), {
      type: 'log',
      id: 3,
      srInput: '27497400',
    });
    assert.deepEqual(parseDraftCommand('log 3 311-27497400 extra'), {
      type: 'log',
      id: 3,
      srInput: '311-27497400',
    });
    assert.equal(parseDraftCommand('log 3 311 27497400')?.type, 'usage');
    assert.equal(parseDraftCommand('log 3 311- 27497400')?.type, 'usage');

    // Free text and incomplete/non-ID/non-SR phrases fall through to processMessage
    assert.equal(parseDraftCommand('log'), null);
    assert.equal(parseDraftCommand('log blocking sidewalk'), null);
    assert.equal(parseDraftCommand('log 3 feet'), null);
    assert.equal(parseDraftCommand('log 3 10001'), null);
    assert.equal(parseDraftCommand('log 3 feet wide'), null);
    assert.equal(parseDraftCommand('log 3 blocks from 10001'), null);
    assert.equal(parseDraftCommand('log 3 near 1234567'), null);
    assert.equal(parseDraftCommand('log 3 feet from 27497400'), null);
    assert.equal(parseDraftCommand('delete'), null);
    assert.equal(parseDraftCommand('delete that'), null);
    assert.equal(parseDraftCommand('resume later'), null);
    assert.equal(parseDraftCommand('resume 0'), null);
  });

  it('logDraftSubmission resets awaitingSubmissionNumber state when logging the pending resumed draft', async () => {
    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const other = createComplaint('pothole', { address: '456 Broadway' });
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));

    await mgr.resumeDraft(draft.id!);
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);

    // Logging a different draft updates it without clearing the pending SR session
    const otherOk = mgr.logDraftSubmission(other.id!, '311-27497401');
    assert.ok(otherOk.includes('311-27497401'));
    assert.equal(getComplaint(other.id!)?.status, 'submitted');
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);

    // Invalid SR keeps the session awaiting an SR number
    const bad = mgr.logDraftSubmission(draft.id!, 'not-an-sr');
    assert.ok(bad.toLowerCase().includes('invalid sr'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);

    // Valid SR marks submitted and exits the pending SR prompt
    const ok = mgr.logDraftSubmission(draft.id!, '311-27497400');
    assert.ok(ok.includes('311-27497400'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);
    assert.equal(mgr.getState().pendingComplaintId, null);
    assert.equal(getComplaint(draft.id!)?.status, 'submitted');
  });

  it('logDraftSubmission and deleteDraft preserve an active gathering session for a new complaint', async () => {
    const saved = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const extra = createComplaint('pothole', { address: '456 Broadway' });
    const gen = mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.processMessage('Snow at 456 Broadway');
    assert.equal(mgr.getState().currentComplaint?.type, 'snow-ice');
    assert.deepEqual(mgr.getState().gatheredFields, { address: '456 Broadway' });

    const logged = mgr.logDraftSubmission(saved.id!, '311-27497400');
    assert.ok(logged.includes('311-27497400'));
    assert.equal(getComplaint(saved.id!)?.status, 'submitted');
    assert.equal(mgr.getState().currentComplaint?.type, 'snow-ice');
    assert.deepEqual(mgr.getState().gatheredFields, { address: '456 Broadway' });

    const deleted = mgr.deleteDraft(extra.id!);
    assert.ok(deleted.toLowerCase().includes('deleted draft'));
    assert.equal(getComplaint(extra.id!), null);
    assert.equal(mgr.getState().currentComplaint?.type, 'snow-ice');
    assert.deepEqual(mgr.getState().gatheredFields, { address: '456 Broadway' });
  });

  it('deleteDraft resets awaitingSubmissionNumber state when deleting the pending resumed draft', async () => {
    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const other = createComplaint('pothole', { address: '456 Broadway' });
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));

    await mgr.resumeDraft(draft.id!);
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);

    // Deleting a different draft keeps the pending session intact
    assert.ok(mgr.deleteDraft(other.id!).toLowerCase().includes('deleted draft'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);

    // Deleting the currently pending draft removes it and exits the SR prompt
    const deleted = mgr.deleteDraft(draft.id!);
    assert.ok(deleted.toLowerCase().includes('deleted draft'));
    assert.equal(getComplaint(draft.id!), null);
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);
    assert.equal(mgr.getState().pendingComplaintId, null);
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
        followUpQuestion: FOLLOW_UP_LOCATION,
      }),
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
      JSON.stringify({ address: '   ', locationType: '' }),
      JSON.stringify(['not', 'an', 'object']),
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

  it('rejects stalled Gemini requests on timeout, aborts the signal, and rolls back state', async () => {
    let aborted = false;
    const stalledGen = (_prompt: string, signal?: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(signal.reason);
        });
      });

    const mgr = new ConversationManager(undefined, false, stalledGen, { timeoutMs: 25 });
    await assert.rejects(
      () => mgr.processMessage('Ice on sidewalk at 123 Main Street'),
      (err: unknown) => err instanceof Error && err.name === 'TimeoutError'
    );
    assert.equal(aborted, true);
    assert.deepEqual(mgr.getState().messages, []);
    assert.equal(mgr.getState().currentComplaint, null);
    assert.deepEqual(mgr.getState().gatheredFields, {});
  });

  it('rolls back messages, complaint, and fields when classifyAndStart or continueGathering throws', async () => {
    const mgr1 = new ConversationManager(undefined, false, async () => {
      throw new Error('Gemini 503');
    });
    await assert.rejects(() => mgr1.processMessage('Snow at 456 Broadway'), /Gemini 503/);
    assert.deepEqual(mgr1.getState().messages, []);
    assert.equal(mgr1.getState().currentComplaint, null);
    assert.deepEqual(mgr1.getState().gatheredFields, {});

    let m = 0;
    const mgr2 = new ConversationManager(undefined, false, async () => {
      m += 1;
      if (m === 1) return CLASSIFY_SNOW_ICE_PARTIAL;
      throw new Error('Gemini 429');
    });
    await mgr2.processMessage('Snow at 456 Broadway');
    const beforeState = mgr2.getState();
    await assert.rejects(() => mgr2.processMessage('the whole block'), /Gemini 429/);
    assert.deepEqual(mgr2.getState().messages, beforeState.messages);
    assert.deepEqual(mgr2.getState().gatheredFields, beforeState.gatheredFields);
  });

  it('keeps submitComplaint idempotent across mid-flight failures before or after DB persistence', async () => {
    let handoffAttempts = 0;
    const mgr1 = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE]), {
      prepareHandoffFn: async (type, fields, preResolved) => {
        if (++handoffAttempts === 1) throw new Error('Transient handoff failure');
        return prepareHandoff(type, fields, preResolved);
      },
    });
    await mgr1.processMessage('Ice on sidewalk at 123 Main Street');
    await assert.rejects(() => mgr1.processMessage('submit'), /Transient handoff failure/);
    assert.equal(listComplaints({ status: 'draft' }).length, 0);
    assert.equal(mgr1.getState().awaitingConfirmation, true);
    assert.ok((await mgr1.processMessage('submit')).toLowerCase().includes('ready to file'));
    assert.equal(listComplaints({ status: 'draft' }).length, 1);

    cleanTestDb();
    let browserAttempts = 0;
    const mgr2 = new ConversationManager(undefined, true, mockGenerate([CLASSIFY_SNOW_ICE]), {
      openInBrowserFn: async () => {
        if (++browserAttempts === 1) throw new Error('Browser launcher error');
        return true;
      },
    });
    await mgr2.processMessage('Ice on sidewalk at 123 Main Street');
    await assert.rejects(() => mgr2.processMessage('submit'), /Browser launcher error/);
    const savedId = mgr2.getState().pendingComplaintId;
    assert.equal(listComplaints({ status: 'draft' }).length, 1);
    assert.equal(mgr2.getState().awaitingConfirmation, true);
    assert.ok(savedId !== null);
    assert.ok((await mgr2.processMessage('submit')).toLowerCase().includes('ready to file'));
    assert.deepEqual(listComplaints({ status: 'draft' }).map((d) => d.id), [savedId]);
  });

  it('tags errors thrown from generate() as Gemini so formatUserError uses Gemini-specific guidance', async () => {
    const mgr = new ConversationManager(undefined, false, async () => {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    });
    let caught: unknown;
    try {
      await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    } catch (error) {
      caught = error;
    }
    assert.ok(formatUserError(caught).includes('GEMINI_API_KEY'));
  });

  it('rolls back state when handleSubmissionNumberResponse fails while awaiting an SR number', async () => {
    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));
    await mgr.resumeDraft(draft.id!);
    const beforeState = mgr.getState();

    const originalHandler = (mgr as unknown as {
      handleSubmissionNumberResponse: (msg: string) => Promise<string> | string;
    }).handleSubmissionNumberResponse;
    (mgr as unknown as {
      handleSubmissionNumberResponse: (msg: string) => Promise<string>;
    }).handleSubmissionNumberResponse = async () => {
      throw new Error('Transient SR save failure');
    };

    try {
      await assert.rejects(() => mgr.processMessage('311-27497400'), /Transient SR save failure/);
    } finally {
      (mgr as unknown as {
        handleSubmissionNumberResponse: (msg: string) => Promise<string> | string;
      }).handleSubmissionNumberResponse = originalHandler;
    }

    assert.deepEqual(mgr.getState().messages, beforeState.messages);
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);

    const retryOut = await mgr.processMessage('311-27497400');
    assert.ok(retryOut.includes('311-27497400'), retryOut);
    assert.equal(getComplaint(draft.id!)?.status, 'submitted');
    assert.equal(getComplaint(draft.id!)?.confirmationNumber, '311-27497400');
  });

  it('completes a 3-turn residential noise filing in exactly 3 LLM calls using inline followUpQuestion', async () => {
    const responses = [
      JSON.stringify({
        complaintType: 'noise-residential',
        confidence: 0.95,
        extractedFields: {},
        needsClarification: false,
        followUpQuestion: '  What is the address where the noise is coming from?  ',
      }),
      JSON.stringify({
        address: '420 West 42nd Street',
        followUpQuestion: 'What type of noise is it? Options: Loud music/party, Banging/pounding, Loud talking, Construction',
      }),
      JSON.stringify({
        noiseType: 'Loud music/party',
        followUpQuestion: 'This should be ignored once all required fields exist',
      }),
    ];
    let callCount = 0;
    const promptsSeen: string[] = [];
    const countingGen = async (prompt: string) => {
      promptsSeen.push(prompt);
      const next = responses[callCount++];
      if (next === undefined) {
        throw new Error(`Unexpected extra LLM call #${callCount}`);
      }
      return next;
    };

    const mgr = new ConversationManager(undefined, false, countingGen);

    const turn1 = await mgr.processMessage('There is loud noise coming from my neighbor');
    assert.equal(callCount, 1);
    assert.equal(turn1, 'What is the address where the noise is coming from?');
    assert.equal(mgr.getState().awaitingConfirmation, false);
    assert.equal(mgr.getState().gatheredFields.followUpQuestion, undefined);

    const turn2 = await mgr.processMessage('420 West 42nd Street');
    assert.equal(callCount, 2);
    assert.equal(
      turn2,
      'What type of noise is it? Options: Loud music/party, Banging/pounding, Loud talking, Construction'
    );
    assert.equal(mgr.getState().awaitingConfirmation, false);
    assert.equal(mgr.getState().gatheredFields.followUpQuestion, undefined);
    // Extraction prompt should include recent conversation context
    assert.ok(promptsSeen[1].includes('There is loud noise coming from my neighbor'));

    const turn3 = await mgr.processMessage('Loud music and a party');
    assert.equal(callCount, 3);
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.deepEqual(mgr.getState().gatheredFields, {
      address: '420 West 42nd Street',
      noiseType: 'Loud music/party',
    });
    assert.ok(!('followUpQuestion' in mgr.getState().gatheredFields));
    assert.ok(!turn3.includes('This should be ignored'));
    assert.ok(!turn3.includes('followUpQuestion'));
    assert.ok(turn3.includes('420 West 42nd Street'));
    assert.ok(turn3.includes('Loud music/party'));
  });

  it('falls back deterministically without a second LLM call when followUpQuestion is omitted, blank, or non-string', async () => {
    const responses = [
      // Turn 1: classification omits followUpQuestion
      JSON.stringify({
        complaintType: 'snow-ice',
        confidence: 0.9,
        extractedFields: { address: '456 Broadway' },
      }),
      // Turn 2: extraction returns whitespace-only followUpQuestion
      JSON.stringify({
        followUpQuestion: '   \n\t  ',
      }),
      // Turn 3: extraction returns non-string followUpQuestion
      JSON.stringify({
        followUpQuestion: 42,
      }),
      // Turn 4: extraction completes required fields
      EXTRACT_LOCATION_TYPE,
    ];
    let callCount = 0;
    const countingGen = async (_prompt: string) => {
      const next = responses[callCount++];
      if (next === undefined) {
        throw new Error(`Unexpected extra LLM call #${callCount}`);
      }
      return next;
    };

    const mgr = new ConversationManager(undefined, false, countingGen);

    const turn1 = await mgr.processMessage('Snow at 456 Broadway');
    assert.equal(callCount, 1);
    assert.ok(turn1.includes('Location type'), `got: ${turn1}`);
    assert.ok(turn1.includes('Sidewalk'), `got: ${turn1}`);
    assert.equal(mgr.getState().awaitingConfirmation, false);

    const turn2 = await mgr.processMessage('not sure yet');
    assert.equal(callCount, 2);
    assert.ok(turn2.includes('Location type'), `got: ${turn2}`);
    assert.equal(mgr.getState().awaitingConfirmation, false);

    const turn3 = await mgr.processMessage('still checking');
    assert.equal(callCount, 3);
    assert.ok(turn3.includes('Location type'), `got: ${turn3}`);
    assert.equal(mgr.getState().awaitingConfirmation, false);

    const turn4 = await mgr.processMessage('Sidewalk');
    assert.equal(callCount, 4);
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.ok(turn4.includes('456 Broadway'));
    assert.ok(turn4.includes('Sidewalk'));
  });

  it('ignores followUpQuestion when all required fields exist and never stores it in gatheredFields', async () => {
    const responses = [
      JSON.stringify({
        complaintType: 'snow-ice',
        confidence: 0.95,
        extractedFields: {
          address: '123 Main Street',
          locationType: 'Sidewalk',
          followUpQuestion: 'Leaked inside extractedFields',
        },
        followUpQuestion: 'Should not be shown on complete classification',
      }),
      JSON.stringify({
        address: '789 Oak Ave',
        followUpQuestion: 'Should not be shown on edit turn',
      }),
    ];
    let callCount = 0;
    const countingGen = async (_prompt: string) => {
      const next = responses[callCount++];
      if (next === undefined) {
        throw new Error(`Unexpected extra LLM call #${callCount}`);
      }
      return next;
    };

    const mgr = new ConversationManager(undefined, false, countingGen);

    const initial = await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    assert.equal(callCount, 1);
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.deepEqual(mgr.getState().gatheredFields, {
      address: '123 Main Street',
      locationType: 'Sidewalk',
    });
    assert.ok(!('followUpQuestion' in mgr.getState().gatheredFields));
    assert.ok(!initial.includes('Should not be shown'));
    assert.ok(!initial.includes('Leaked inside extractedFields'));

    await mgr.processMessage('edit');
    const edited = await mgr.processMessage('Actually 789 Oak Ave');
    assert.equal(callCount, 2);
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.deepEqual(mgr.getState().gatheredFields, {
      address: '789 Oak Ave',
      locationType: 'Sidewalk',
    });
    assert.ok(!('followUpQuestion' in mgr.getState().gatheredFields));
    assert.ok(!edited.includes('Should not be shown'));
    assert.ok(edited.includes('789 Oak Ave'));
  });

  const geoFeature = (id: string, label: string, borough: string, lng: number, lat: number) => ({
    type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] },
    properties: { id, gid: id, source_id: id, name: label, layer: 'address', borough, confidence: 0.9, label },
  });
  async function withGeoFetch(handler: (url: string) => Promise<Response> | Response, run: () => Promise<void>) {
    const prevOffline = process.env.GEO_OFFLINE;
    const originalFetch = globalThis.fetch;
    delete process.env.GEO_OFFLINE;
    globalThis.fetch = (async (input: string | URL | Request) =>
      handler(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)) as typeof fetch;
    try { await run(); } finally {
      globalThis.fetch = originalFetch;
      if (prevOffline === undefined) delete process.env.GEO_OFFLINE; else process.env.GEO_OFFLINE = prevOffline;
    }
  }

  it('geocodes before confirmation, supports multi-borough selection, and reuses selection on yes', async () => {
    let fetchCalls = 0;
    await withGeoFetch(() => {
      fetchCalls++;
      return new Response(JSON.stringify({ features: [
        geoFeature('1', '123 Broadway, Manhattan, NY', 'Manhattan', -74.011, 40.709),
        geoFeature('2', '123 Broadway, Brooklyn, NY', 'Brooklyn', -73.963, 40.71),
      ] }), { status: 200 });
    }, async () => {
      const gen = mockGenerate([JSON.stringify({ complaintType: 'snow-ice', confidence: 0.95, extractedFields: { address: '123 Broadway', locationType: 'Sidewalk' } })]);
      const mgr = new ConversationManager(undefined, false, gen);
      const summary = await mgr.processMessage('Ice on sidewalk at 123 Broadway');
      assert.equal(fetchCalls, 1);
      assert.ok(summary.includes('Verified address: 123 Broadway, Manhattan, NY') && summary.includes('2. 123 Broadway, Brooklyn, NY'));
      assert.ok((await mgr.processMessage('9')).includes('between 1 and 2') && mgr.getState().awaitingConfirmation);
      const switched = await mgr.processMessage('2');
      assert.ok(switched.includes('Verified address: 123 Broadway, Brooklyn, NY') && switched.includes('Borough: Brooklyn'));
      await mgr.processMessage('yes');
      assert.equal(fetchCalls, 1);
      const saved = getComplaint(mgr.getState().pendingComplaintId!)!;
      assert.equal(saved.borough, 'Brooklyn');
      assert.equal(saved.latitude, 40.71);
      assert.equal(saved.longitude, -73.963);
    });
  });

  it('warns on network failure and still allows filing with yes without re-querying', async () => {
    let fetchCalls = 0;
    await withGeoFetch(() => { fetchCalls++; throw new DOMException('timed out', 'TimeoutError'); }, async () => {
      const mgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE]));
      const summary = await mgr.processMessage('Ice on sidewalk at 123 Main Street');
      assert.equal(fetchCalls, 1);
      assert.ok(summary.includes('Warning: Could not verify "123 Main Street"') && summary.includes('track'));
      const handoff = await mgr.processMessage('yes');
      assert.equal(fetchCalls, 1);
      assert.ok(handoff.toLowerCase().includes('ready to file'));
    });
  });

  it('invalidates cached geocode on location edit and does not hijack numbers during edits', async () => {
    const queries: string[] = [];
    await withGeoFetch((url) => {
      queries.push(url);
      const features = url.includes('789')
        ? [geoFeature('3', '789 Oak Ave, Queens, NY', 'Queens', -73.95, 40.68)]
        : [geoFeature('1', '123 Broadway, Manhattan, NY', 'Manhattan', -74.011, 40.709), geoFeature('2', '123 Broadway, Brooklyn, NY', 'Brooklyn', -73.963, 40.71)];
      return new Response(JSON.stringify({ features }), { status: 200 });
    }, async () => {
      const gen = mockGenerate([
        JSON.stringify({ complaintType: 'snow-ice', confidence: 0.95, extractedFields: { address: '123 Broadway', locationType: 'Sidewalk' } }),
        JSON.stringify({ extendedArea: '2 blocks' }),
        JSON.stringify({ address: '789 Oak Ave' }),
      ]);
      const mgr = new ConversationManager(undefined, false, gen);
      await mgr.processMessage('Ice at 123 Broadway');
      await mgr.processMessage('edit');
      const afterNonLocEdit = await mgr.processMessage('2');
      assert.equal(mgr.getState().gatheredFields.extendedArea, '2 blocks');
      assert.equal(queries.length, 1);
      assert.ok(afterNonLocEdit.includes('Verified address: 123 Broadway, Manhattan, NY'));
      await mgr.processMessage('edit');
      const afterLocEdit = await mgr.processMessage('789 Oak Ave');
      assert.equal(queries.length, 2);
      assert.ok(afterLocEdit.includes('Verified address: 789 Oak Ave, Queens, NY'));
      assert.equal(mgr.getState().locationCandidates?.length, 1);
    });
  });

  it('parseDraftCommand handles edit commands and idle usage guidance without breaking natural language', () => {
    assert.deepEqual(parseDraftCommand('edit'), { type: 'edit' });
    assert.deepEqual(parseDraftCommand('EDIT #3'), { type: 'edit', id: 3 });
    assert.equal(parseDraftCommand('edit abc'), null);
    assert.equal(parseDraftCommand('edit 0'), null);

    // Idle mode returns targeted usage guidance for bare/malformed draft commands
    assert.equal(parseDraftCommand('log', { idle: true })?.type, 'usage');
    assert.equal(parseDraftCommand('log 3', { idle: true })?.type, 'usage');
    assert.equal(parseDraftCommand('log 0', { idle: true })?.type, 'usage');
    assert.equal(parseDraftCommand('delete', { idle: true })?.type, 'usage');
    assert.equal(parseDraftCommand('delete abc', { idle: true })?.type, 'usage');
    assert.equal(parseDraftCommand('resume 0', { idle: true })?.type, 'usage');
    assert.equal(parseDraftCommand('resume abc', { idle: true })?.type, 'usage');
    assert.equal(parseDraftCommand('edit 0', { idle: true })?.type, 'usage');
    assert.equal(parseDraftCommand('edit abc', { idle: true })?.type, 'usage');

    // Idle mode routes digit-bearing malformed SR tokens to logDraftSubmission
    const badSrCmd = parseDraftCommand('log 3 311-123', { idle: true });
    assert.deepEqual(badSrCmd, { type: 'log', id: 3, srInput: '311-123' });

    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const mgr = new ConversationManager(undefined, false, () => {
      throw new Error('generateFn should not be called');
    });
    const parsedForDraft = parseDraftCommand(`log ${draft.id} 311-123`, { idle: true });
    assert.equal(parsedForDraft?.type, 'log');
    if (parsedForDraft?.type === 'log') {
      const err = mgr.logDraftSubmission(parsedForDraft.id, parsedForDraft.srInput);
      assert.ok(err.toLowerCase().includes('invalid sr'), `got: ${err}`);
    }

    // Natural-language phrases still fall through to processMessage even when idle
    assert.equal(parseDraftCommand('log blocking sidewalk', { idle: true }), null);
    assert.equal(parseDraftCommand('log 3 feet', { idle: true }), null);
    assert.equal(parseDraftCommand('log 3 feet wide', { idle: true }), null);
    assert.equal(parseDraftCommand('delete that', { idle: true }), null);
    assert.equal(parseDraftCommand('resume later', { idle: true }), null);
    assert.equal(parseDraftCommand('edit later', { idle: true }), null);
  });

  it('multi-draft lists from resumeDraft and editDraft include location and creation date', async () => {
    const first = createComplaint('pothole', { location: '100 Main St', surface: 'Street/roadway' });
    const second = createComplaint('pothole', { location: '200 Broadway', surface: 'Crosswalk' });
    const noLoc = createComplaint('graffiti', {});
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));

    const resumeList = await mgr.resumeDraft();
    const editList = await mgr.editDraft();
    const firstDate = first.createdAt.toLocaleDateString();
    const secondDate = second.createdAt.toLocaleDateString();

    for (const output of [resumeList, editList]) {
      assert.ok(output.includes(`#${first.id} - Pothole - 100 Main St (${firstDate})`), `got: ${output}`);
      assert.ok(output.includes(`#${second.id} - Pothole - 200 Broadway (${secondDate})`), `got: ${output}`);
      assert.ok(output.includes(`#${noLoc.id} - Graffiti (${noLoc.createdAt.toLocaleDateString()})`), `got: ${output}`);
    }
    assert.ok(resumeList.includes('resume <id>'));
    assert.ok(editList.includes('edit <id>'));
  });

  it('editDraft loads confirmation, updates the existing draft in place, and preserves drafts on cancel', async () => {
    const gen = mockGenerate([JSON.stringify({ address: '789 Oak Ave' })]);
    const mgr = new ConversationManager(undefined, false, gen);

    assert.ok((await mgr.editDraft()).toLowerCase().includes('no saved drafts'));
    assert.ok((await mgr.editDraft(999)).toLowerCase().includes('not found'));

    const filed = createComplaint('pothole', { location: '100 Main St', surface: 'Street/roadway' });
    updateComplaint(filed.id!, {
      status: 'submitted',
      confirmationNumber: '311-11111111',
      submittedAt: new Date(),
    });
    assert.ok((await mgr.editDraft(filed.id!)).toLowerCase().includes('already filed'));

    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });

    // Editing without ID opens the sole draft; cancelling does NOT delete it
    const summary = await mgr.editDraft();
    assert.ok(summary.includes('123 Main Street'), `got: ${summary}`);
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.equal(mgr.getState().currentComplaint?.id, draft.id);

    const cancelled = await mgr.processMessage('cancel');
    assert.ok(cancelled.toLowerCase().includes('cancelled'));
    assert.ok(getComplaint(draft.id!) !== null);
    assert.equal(getComplaint(draft.id!)?.status, 'draft');

    // Editing by ID applies field changes and updates the same row on yes
    await mgr.editDraft(draft.id!);
    await mgr.processMessage('edit');
    const updatedSummary = await mgr.processMessage('Change address to 789 Oak Ave');
    assert.ok(updatedSummary.includes('789 Oak Ave'), `got: ${updatedSummary}`);
    assert.equal(mgr.getState().awaitingConfirmation, true);

    const handoff = await mgr.processMessage('yes');
    assert.ok(handoff.toLowerCase().includes('ready to file'), `got: ${handoff}`);
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);

    const allDrafts = listComplaints({ status: 'draft' });
    assert.equal(allDrafts.length, 1);
    assert.equal(allDrafts[0].id, draft.id);
    assert.equal(allDrafts[0].fields.address, '789 Oak Ave');
    assert.equal(allDrafts[0].fields.locationType, 'Sidewalk');
  });

  it('typing edit while awaiting an SR number enters the edit flow for pendingComplaintId', async () => {
    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const gen = mockGenerate([JSON.stringify({ address: '555 Park Ave' })]);
    const mgr = new ConversationManager(undefined, false, gen);

    await mgr.resumeDraft(draft.id!);
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);

    const summary = await mgr.processMessage('edit');
    assert.ok(summary.includes('123 Main Street'), `got: ${summary}`);
    assert.equal(mgr.getState().awaitingSubmissionNumber, false);
    assert.equal(mgr.getState().awaitingConfirmation, true);
    assert.equal(mgr.getState().currentComplaint?.id, draft.id);
    assert.ok(getComplaint(draft.id!) !== null);

    await mgr.processMessage('edit');
    await mgr.processMessage('Actually 555 Park Ave');
    const handoff = await mgr.processMessage('yes');
    assert.ok(handoff.toLowerCase().includes('ready to file'));
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal(mgr.getState().pendingComplaintId, draft.id);
    assert.equal(listComplaints({ status: 'draft' }).length, 1);
    assert.equal(getComplaint(draft.id!)?.fields.address, '555 Park Ave');
  });

  it('routes natural-language track intent to trackComplaints and history intent to showHistory', async () => {
    const c = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    updateComplaint(c.id!, {
      status: 'submitted', confirmationNumber: '311-90000001',
      nycUniqueKey: '9001', submittedAt: new Date('2026-03-01T12:00:00.000Z'),
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify([{
      unique_key: '9001', created_date: '2026-03-01T12:00:00',
      complaint_type: 'Snow or Ice', status: 'Closed',
    }]), { status: 200 })) as typeof fetch;

    try {
      const mgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_TRACK, CLASSIFY_HISTORY]));
      const trackOut = await mgr.processMessage('did NYC update my snow complaint?');
      assert.ok(trackOut.includes('Checking NYC Open Data') && trackOut.includes('Closed'), trackOut);
      assert.equal(mgr.getState().currentComplaint, null);

      const historyOut = await mgr.processMessage('list my saved complaints');
      assert.ok(historyOut.includes('Your recent complaints') && historyOut.includes('311-90000001'), historyOut);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('escapes continueGathering on local cancel phrases and LLM cancel intent', async () => {
    for (const phrase of ['  forget it  ', 'stop', 'abort', 'start over']) {
      const mgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL]));
      await mgr.processMessage('Snow at 456 Broadway');
      const res = await mgr.processMessage(phrase);
      assert.ok(res.toLowerCase().includes('cancelled'), res);
      assert.equal(mgr.getState().currentComplaint, null);
    }

    const mgrLlm = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, EXTRACT_CANCEL]));
    await mgrLlm.processMessage('Snow at 456 Broadway');
    const res = await mgrLlm.processMessage('actually drop this report');
    assert.ok(res.toLowerCase().includes('cancelled'), res);
    assert.equal(mgrLlm.getState().currentComplaint, null);
  });

  it('handles switch intent in continueGathering for partial, complete, and missing complaint types', async () => {
    const switchWithFollowUp = JSON.stringify({
      ...JSON.parse(EXTRACT_SWITCH_POTHOLE),
      followUpQuestion: FOLLOW_UP_POTHOLE_SURFACE,
    });
    const mgrPartial = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, switchWithFollowUp]));
    await mgrPartial.processMessage('Snow at 456 Broadway');
    const followUp = await mgrPartial.processMessage('actually this is a pothole on 5th Ave and 42nd St');
    assert.equal(followUp, FOLLOW_UP_POTHOLE_SURFACE);
    assert.equal(mgrPartial.getState().currentComplaint?.type, 'pothole');
    assert.deepEqual(mgrPartial.getState().gatheredFields, { location: '5th Ave and 42nd St' });

    const mgrPartialFallback = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, EXTRACT_SWITCH_POTHOLE]));
    await mgrPartialFallback.processMessage('Snow at 456 Broadway');
    const deterministicFollowUp = await mgrPartialFallback.processMessage('actually this is a pothole on 5th Ave and 42nd St');
    assert.ok(deterministicFollowUp.includes('Street/roadway'), deterministicFollowUp);
    assert.equal(mgrPartialFallback.getState().currentComplaint?.type, 'pothole');
    assert.deepEqual(mgrPartialFallback.getState().gatheredFields, { location: '5th Ave and 42nd St' });

    const mgrComplete = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, EXTRACT_SWITCH_POTHOLE_COMPLETE]));
    await mgrComplete.processMessage('Snow at 456 Broadway');
    const confirm = await mgrComplete.processMessage('actually a roadway pothole at 5th Ave and 42nd St');
    assert.equal(mgrComplete.getState().currentComplaint?.type, 'pothole');
    assert.equal(mgrComplete.getState().awaitingConfirmation, true);
    assert.ok(confirm.includes('Pothole Complaint'), confirm);

    const mgrFallback = new ConversationManager(undefined, false, mockGenerate([
      CLASSIFY_SNOW_ICE_PARTIAL, EXTRACT_SWITCH_MISSING_TYPE,
      JSON.stringify({ complaintType: 'pothole', confidence: 0.95, extractedFields: { location: '5th Ave', surface: 'Bike lane' } }),
    ]));
    await mgrFallback.processMessage('Snow at 456 Broadway');
    const reclassified = await mgrFallback.processMessage('wrong type, report a bike lane pothole on 5th Ave');
    assert.equal(mgrFallback.getState().currentComplaint?.type, 'pothole');
    assert.equal(mgrFallback.getState().awaitingConfirmation, true);
    assert.ok(reclassified.includes('Bike lane'), reclassified);
  });

  it('persists rejected keys across single and repeated unlinks and never re-links them on track', async () => {
    const originalFetch = globalThis.fetch;
    const sameCandidates = [
      {
        unique_key: '9001',
        created_date: '2026-03-01T12:15:00',
        complaint_type: 'HEAT/HOT WATER',
        status: 'Closed',
        latitude: '40.75802',
        longitude: '-73.9855',
      },
      {
        unique_key: '9002',
        created_date: '2026-03-01T12:30:00',
        complaint_type: 'HEAT/HOT WATER',
        status: 'Open',
        latitude: '40.75808',
        longitude: '-73.9855',
      },
    ];
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(sameCandidates), { status: 200 })) as typeof fetch;

    try {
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
        nycUniqueKey: '9001',
        nycStatus: 'Closed',
        nycCheckedAt: new Date('2026-03-01T12:20:00.000Z'),
      });

      const mgr = new ConversationManager(undefined, false, mockGenerate([]));

      // First unlink: persists 9001 and uses plain-language confirmation
      const firstUnlink = mgr.unlinkComplaint(c.id!);
      assert.ok(firstUnlink.includes('Unlinked') && firstUnlink.includes('9001'));
      assert.ok(firstUnlink.includes('skip'));
      assert.ok(!firstUnlink.includes('was key'));
      assert.deepEqual(getComplaint(c.id!)!.nycRejectedKeys, ['9001']);

      // Track against the unchanged candidate set skips 9001 and links 9002
      await mgr.trackComplaints();
      assert.equal(getComplaint(c.id!)!.nycUniqueKey, '9002');
      assert.deepEqual(getComplaint(c.id!)!.nycRejectedKeys, ['9001']);

      // Second unlink: preserves both 9001 and 9002 without duplicates
      mgr.unlinkComplaint(c.id!);
      assert.deepEqual(getComplaint(c.id!)!.nycRejectedKeys, ['9001', '9002']);

      // Track again skips both and reports skipped records with no re-link
      const emptyTrackOut = await mgr.trackComplaints();
      assert.equal(getComplaint(c.id!)!.nycUniqueKey, null);
      assert.ok(emptyTrackOut.includes('no new match'), `got: ${emptyTrackOut}`);
      assert.ok(emptyTrackOut.includes('2 previously unlinked records skipped'), `got: ${emptyTrackOut}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('skips rejected keys on cross-street track searches', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([
        {
          unique_key: '9101',
          created_date: '2026-03-01T12:15:00',
          complaint_type: 'Traffic Signal Condition',
          status: 'Closed',
        },
        {
          unique_key: '9102',
          created_date: '2026-03-01T12:45:00',
          complaint_type: 'Traffic Signal Condition',
          status: 'Open',
        },
      ]), { status: 200 })) as typeof fetch;

    try {
      const c = createComplaint('traffic-signal', {
        intersection: 'Broadway & 42nd St',
        issueType: 'Light out',
      });
      updateComplaint(c.id!, {
        status: 'submitted',
        borough: 'MANHATTAN',
        submittedAt: new Date('2026-03-01T12:00:00.000Z'),
        nycRejectedKeys: ['9101'],
      });

      const mgr = new ConversationManager(undefined, false, mockGenerate([]));
      await mgr.trackComplaints();
      assert.equal(getComplaint(c.id!)!.nycUniqueKey, '9102');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('shows matched complaint type, address when present, created date, and unlink hint on linked track refreshes', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("9201")) {
        return new Response(JSON.stringify([{
          unique_key: '9201',
          created_date: '2026-03-01T14:22:00.000',
          complaint_type: 'HEAT/HOT WATER',
          incident_address: '100 MAIN ST',
          status: 'Open',
          resolution_description: 'Inspector assigned',
        }]), { status: 200 });
      }
      return new Response(JSON.stringify([{
        unique_key: '9202',
        created_date: '2026-03-02T09:00:00',
        complaint_type: 'Noise - Residential',
        status: 'In Progress',
      }]), { status: 200 });
    }) as typeof fetch;

    try {
      const c1 = createComplaint('heat-hot-water', {
        buildingAddress: '100 Main St',
        apartmentNumber: '2A',
        issueType: 'Heat',
        scope: 'My apartment only',
      });
      updateComplaint(c1.id!, { status: 'submitted', nycUniqueKey: '9201' });

      const c2 = createComplaint('noise-residential', {
        address: '200 Broadway',
        noiseType: 'Loud Music/Party',
      });
      updateComplaint(c2.id!, { status: 'submitted', nycUniqueKey: '9202' });

      const mgr = new ConversationManager(undefined, false, mockGenerate([]));
      const out = await mgr.trackComplaints();

      assert.ok(out.includes('Open - HEAT/HOT WATER, 100 MAIN ST, filed 2026-03-01'), `got: ${out}`);
      assert.ok(out.includes('Inspector assigned'), `got: ${out}`);
      assert.ok(out.includes(`wrong match? run "unlink ${c1.id}"`), `got: ${out}`);

      assert.ok(out.includes('In Progress - Noise - Residential, filed 2026-03-02'), `got: ${out}`);
      assert.ok(out.includes(`wrong match? run "unlink ${c2.id}"`), `got: ${out}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

});
