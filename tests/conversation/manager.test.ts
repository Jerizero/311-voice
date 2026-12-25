import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

// Keep the assisted-submission geocode step offline and deterministic.
process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { getDb } from '../../src/storage/db.js';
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
    const gen = mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION]);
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

  it('batches linked lookups (including closed), bounds concurrency to 4, and preserves order on 20 complaints', async () => {
    const originalFetch = globalThis.fetch;
    const urls: URL[] = [];
    let inFlight = 0;
    let maxConcurrent = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      urls.push(url);
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;

      const where = url.searchParams.get('$where') ?? '';
      if (where.startsWith('unique_key in (')) {
        const keys = [...where.matchAll(/'(\d+)'/g)].map((m) => m[1]);
        return new Response(JSON.stringify(keys.map((k) => (
          k === '60000'
            ? { unique_key: k, created_date: '2026-03-01T12:00:00', complaint_type: 'Street Condition', status: 'Open' }
            : Number(k) >= 60000
              ? { unique_key: k, created_date: '2026-03-01T12:00:00', complaint_type: 'Street Condition', status: 'Closed', resolution_description: 'Repaired by DOT.' }
              : { unique_key: k, created_date: '2026-03-01T12:00:00', complaint_type: 'Street Condition', status: 'In Progress' }
        ))), { status: 200 });
      }
      const m = where.match(/latitude between ([0-9.]+) and ([0-9.]+)/);
      const midLat = m ? ((Number(m[1]) + Number(m[2])) / 2).toFixed(5) : '40.75800';
      return new Response(JSON.stringify([{
        unique_key: `9${Math.round(Number(midLat) * 10000)}`, created_date: '2026-03-01T12:15:00',
        complaint_type: 'Street Condition', status: 'Open', latitude: midLat, longitude: '-73.9855',
      }]), { status: 200 });
    }) as typeof fetch;

    const db = getDb();
    const origPrepare = db.prepare.bind(db);
    const preparedDuringTrack: string[] = [];
    const seed = (lat: number, extra: Parameters<typeof updateComplaint>[1] = {}) => {
      const c = createComplaint('pothole', { location: '1 Main St', surface: 'Street/roadway' });
      updateComplaint(c.id!, {
        status: 'submitted', latitude: lat, longitude: -73.9855, borough: 'MANHATTAN',
        submittedAt: new Date('2026-03-01T12:00:00.000Z'), ...extra,
      });
      return c.id!;
    };

    try {
      const createdIds: number[] = [
        ...Array.from({ length: 10 }, (_, i) => seed(40.75 + i * 0.001, {
          confirmationNumber: `311-1000000${i}`, nycUniqueKey: String(50000 + i), nycStatus: 'Open',
        })),
        ...Array.from({ length: 5 }, (_, i) => seed(40.76 + i * 0.001, {
          confirmationNumber: `311-2000000${i}`, nycUniqueKey: String(60000 + i), nycStatus: i === 0 ? 'closed' : 'Closed',
        })),
        ...Array.from({ length: 5 }, (_, i) => seed(40.77 + i * 0.001, { confirmationNumber: `311-3000000${i}` })),
      ];

      db.prepare = ((sql: string) => { preparedDuringTrack.push(sql); return origPrepare(sql); }) as typeof db.prepare;
      const out = await new ConversationManager(undefined, false, mockGenerate([])).trackComplaints();
      db.prepare = origPrepare;

      assert.equal(urls.length, 6, `expected 1 batched + 5 unlinked requests, got ${urls.length}`);
      assert.equal(maxConcurrent, 4, `expected peak concurrency 4, got ${maxConcurrent}`);
      const batchCalls = urls.filter((u) => (u.searchParams.get('$where') ?? '').startsWith('unique_key in ('));
      assert.equal(batchCalls.length, 1);
      assert.equal(batchCalls[0].searchParams.get('$limit'), '15');
      assert.ok((batchCalls[0].searchParams.get('$where') ?? '').includes('60000'), 'closed keys must be queried');
      assert.equal(preparedDuringTrack.filter((s) => /SELECT \* FROM complaints WHERE id = \?/i.test(s)).length, 0);

      const outLines = out.split('\n').slice(2);
      const complaintLines = outLines.filter((l) => l.startsWith('#'));
      assert.equal(complaintLines.length, 20);
      assert.deepEqual(complaintLines.map((l) => Number(l.match(/^#(\d+)/)?.[1])), [...createdIds].reverse());
      assert.ok(complaintLines.some((l) => l.includes('(SR 311-20000000): Open')));
      assert.ok(out.includes('(SR 311-20000001): Closed\n   Repaired by DOT.'));
      assert.equal(getComplaint(createdIds[0])!.nycStatus, 'In Progress');
      assert.equal(getComplaint(createdIds[10])!.nycStatus, 'Open');
      assert.ok(getComplaint(createdIds[19])!.nycUniqueKey !== null);
    } finally {
      db.prepare = origPrepare;
      globalThis.fetch = originalFetch;
    }
  });

  it('falls back to findCandidates when a linked key is missing, retains resolution on re-track, and isolates partial fetch failures', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const where = url.searchParams.get('$where') ?? '';
      if (where.startsWith('unique_key in (')) {
        return new Response(JSON.stringify([{
          unique_key: '90001', created_date: '2026-03-01T12:00:00', complaint_type: 'Street Condition',
          status: 'Closed', resolution_description: 'Repaired by DOT.',
        }]), { status: 200 });
      }
      if (where.includes('40.78')) throw new Error('simulated network failure');
      return new Response(JSON.stringify([{
        unique_key: '90099', created_date: '2026-03-01T12:15:00', complaint_type: 'Street Condition',
        status: 'Open', latitude: '40.75805', longitude: '-73.9855',
      }]), { status: 200 });
    }) as typeof fetch;

    const seed = (lat: number, extra: Parameters<typeof updateComplaint>[1] = {}) => {
      const c = createComplaint('pothole', { location: '1 Main St', surface: 'Street/roadway' });
      updateComplaint(c.id!, {
        status: 'submitted', latitude: lat, longitude: -73.9855, borough: 'MANHATTAN',
        submittedAt: new Date('2026-03-01T12:00:00.000Z'), ...extra,
      });
      return c.id!;
    };

    try {
      const okId = seed(40.75, { nycUniqueKey: '90001', nycStatus: 'Open' });
      const missingId = seed(40.758, { nycUniqueKey: '90002', nycStatus: 'Open' });
      const failingId = seed(40.785);

      const mgr = new ConversationManager(undefined, false, mockGenerate([]));
      const out = await mgr.trackComplaints();
      assert.ok(out.includes(`#${okId} Pothole: Closed`) && out.includes('Repaired by DOT.'), `got: ${out}`);
      assert.ok(out.includes(`#${missingId} Pothole: Open - Street Condition`), `got: ${out}`);
      assert.ok(out.includes(`#${failingId} Pothole: couldn't reach NYC Open Data (simulated network failure).`), `got: ${out}`);
      assert.equal(getComplaint(okId)!.nycStatus, 'Closed');
      assert.equal(getComplaint(missingId)!.nycUniqueKey, '90099');

      // Re-tracking an already-closed complaint still prints its resolution description.
      const secondOut = await mgr.trackComplaints();
      assert.ok(secondOut.includes(`#${okId} Pothole: Closed\n   Repaired by DOT.`), `got: ${secondOut}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

});
