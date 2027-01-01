import { describe, it, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.GEO_OFFLINE = '1';

import { setupTestDb, cleanTestDb, teardownTestDb } from '../helpers/db-setup.js';
import { ConversationManager } from '../../src/conversation/manager.js';
import { routeCliCommand } from '../../src/conversation/commands.js';
import { createComplaint, getComplaint, updateComplaint } from '../../src/storage/complaints.js';
import { mockGenerate, CLASSIFY_SNOW_ICE, CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION } from '../helpers/mock-generate.js';

const TEST_HELP = 'HELP TEXT';

describe('routeCliCommand', () => {
  before(() => setupTestDb());
  afterEach(() => cleanTestDb());
  after(() => teardownTestDb());

  it('handles idle cancel locally with zero LLM calls, resets gathering, and delegates confirmation/SR cancel', async () => {
    let calls = 0;
    const idleMgr = new ConversationManager(undefined, false, async () => { calls++; return '{}'; });
    const idleRes = await routeCliCommand('cancel', idleMgr, TEST_HELP);
    assert.equal(idleRes.handled, true);
    assert.ok(idleRes.output?.toLowerCase().includes('nothing to cancel'), idleRes.output);
    assert.equal(calls, 0);

    const gatherMgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION]));
    await gatherMgr.processMessage('Snow at 456 Broadway');
    assert.equal((await routeCliCommand('cancel', gatherMgr, TEST_HELP)).handled, true);
    assert.equal(gatherMgr.getState().currentComplaint, null);

    const mgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE]));
    await mgr.processMessage('Ice on sidewalk at 123 Main Street');
    assert.deepEqual(await routeCliCommand('cancel', mgr, TEST_HELP), { handled: false });
    await mgr.processMessage('yes');
    assert.deepEqual(await routeCliCommand('cancel', mgr, TEST_HELP), { handled: false });
  });

  it('allows read-only history in all states without mutating ConversationState', async () => {
    createComplaint('pothole', { location: '100 Main St', surface: 'Street/roadway' });
    const mgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION, JSON.stringify({ locationType: 'Sidewalk' })]));

    for (const step of [
      async () => {},
      async () => { await mgr.processMessage('Snow at 456 Broadway'); },
      async () => { await mgr.processMessage('Sidewalk'); },
      async () => { await mgr.processMessage('yes'); },
    ]) {
      await step();
      const beforeState = mgr.getState();
      const res = await routeCliCommand('history', mgr, TEST_HELP);
      assert.equal(res.handled, true);
      assert.ok(res.output?.includes('Pothole'), res.output);
      assert.deepEqual(mgr.getState(), beforeState);
    }
  });

  it('prints state-specific hints when track is blocked mid-complaint', async () => {
    const mgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION, JSON.stringify({ locationType: 'Sidewalk' })]));
    await mgr.processMessage('Snow at 456 Broadway');
    const gatherTrack = await routeCliCommand('track', mgr, TEST_HELP);
    assert.ok(gatherTrack.handled && gatherTrack.output?.includes('cancel'), gatherTrack.output);

    await mgr.processMessage('Sidewalk');
    const confirmTrack = await routeCliCommand('track', mgr, TEST_HELP);
    assert.ok(confirmTrack.handled && confirmTrack.output?.includes('yes'), confirmTrack.output);

    await mgr.processMessage('yes');
    const srTrack = await routeCliCommand('track', mgr, TEST_HELP);
    assert.ok(srTrack.handled && srTrack.output?.includes('SR number') && srTrack.output?.includes('skip'), srTrack.output);
    assert.ok(!srTrack.output?.toLowerCase().includes('cancel'), srTrack.output);
  });

  it('routes help, quit/exit, empty input, idle track, unlink, draft commands, and falls through for free text', async () => {
    const mgr = new ConversationManager(undefined, false, mockGenerate([]));
    assert.deepEqual(await routeCliCommand('   ', mgr, TEST_HELP), { handled: true });
    assert.deepEqual(await routeCliCommand('help', mgr, TEST_HELP), { handled: true, output: TEST_HELP });
    assert.deepEqual(await routeCliCommand('?', mgr, TEST_HELP), { handled: true, output: TEST_HELP });
    assert.deepEqual(await routeCliCommand('quit', mgr, TEST_HELP), { handled: true, output: 'Goodbye!', exit: true });
    assert.deepEqual(await routeCliCommand('exit', mgr, TEST_HELP), { handled: true, output: 'Goodbye!', exit: true });
    assert.ok((await routeCliCommand('track', mgr, TEST_HELP)).output?.includes('No filed complaints'));
    assert.ok((await routeCliCommand('unlink', mgr, TEST_HELP)).output?.includes('Usage: unlink'));

    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    assert.ok((await routeCliCommand(`log ${draft.id} 311 12345678`, mgr, TEST_HELP)).output?.includes('Usage: log'));
    assert.equal((await routeCliCommand(`resume ${draft.id}`, mgr, TEST_HELP)).handled, true);
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.equal((await routeCliCommand(`log ${draft.id} 311-12345678`, mgr, TEST_HELP)).handled, true);
    assert.equal(getComplaint(draft.id!)?.status, 'submitted');

    updateComplaint(draft.id!, { nycUniqueKey: '5555' });
    assert.ok((await routeCliCommand(`unlink ${draft.id}`, mgr, TEST_HELP)).output?.includes('Unlinked'));

    const draft2 = createComplaint('pothole', { location: '456 Broadway', surface: 'Street/roadway' });
    assert.equal((await routeCliCommand(`delete ${draft2.id}`, mgr, TEST_HELP)).handled, true);
    assert.equal(getComplaint(draft2.id!), null);
    assert.deepEqual(await routeCliCommand('there is a pothole on 5th ave', mgr, TEST_HELP), { handled: false });
  });

  it('routes idle draft usage help, edit [id], mid-complaint edit blocking, and bare edit passthrough', async () => {
    const draft = createComplaint('snow-ice', { address: '123 Main Street', locationType: 'Sidewalk' });
    const mgr = new ConversationManager(undefined, false, mockGenerate([CLASSIFY_SNOW_ICE_PARTIAL, FOLLOW_UP_LOCATION]));

    assert.ok((await routeCliCommand('log', mgr, TEST_HELP)).output?.includes('Usage: log'));
    assert.ok((await routeCliCommand('delete', mgr, TEST_HELP)).output?.includes('Usage: delete'));
    assert.ok((await routeCliCommand('edit abc', mgr, TEST_HELP)).output?.includes('Usage: edit'));

    // Idle edit opens the draft into awaitingConfirmation
    const editRes = await routeCliCommand(`edit ${draft.id}`, mgr, TEST_HELP);
    assert.equal(editRes.handled, true);
    assert.ok(editRes.output?.includes('123 Main Street'), editRes.output);
    assert.equal(mgr.getState().awaitingConfirmation, true);

    // Bare "edit" passes through during confirmation, while "edit <id>" is blocked
    assert.deepEqual(await routeCliCommand('edit', mgr, TEST_HELP), { handled: false });
    const blockedConfirm = await routeCliCommand(`edit ${draft.id}`, mgr, TEST_HELP);
    assert.equal(blockedConfirm.handled, true);
    assert.ok(blockedConfirm.output?.includes('yes'), blockedConfirm.output);

    // Advance to awaitingSubmissionNumber: bare "edit" passes through, "edit <id>" is blocked
    await mgr.processMessage('yes');
    assert.equal(mgr.getState().awaitingSubmissionNumber, true);
    assert.deepEqual(await routeCliCommand('edit', mgr, TEST_HELP), { handled: false });
    const blockedSr = await routeCliCommand(`edit ${draft.id}`, mgr, TEST_HELP);
    assert.equal(blockedSr.handled, true);
    assert.ok(blockedSr.output?.includes('SR number'), blockedSr.output);

    // During gathering, both bare "edit" and "edit <id>" are blocked
    mgr.reset();
    await mgr.processMessage('Snow at 456 Broadway');
    const blockedGather = await routeCliCommand('edit', mgr, TEST_HELP);
    assert.equal(blockedGather.handled, true);
    assert.ok(blockedGather.output?.includes('cancel'), blockedGather.output);
  });
});
