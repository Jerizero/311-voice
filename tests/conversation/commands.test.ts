import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConversationManager } from '../../src/conversation/manager.js';
import { routeCliCommand, type CommandManager } from '../../src/conversation/commands.js';
import type { ConversationState } from '../../src/complaints/types.js';

const HELP_TEXT = 'Help text';
const baseState: ConversationState = {
  currentComplaint: null, gatheredFields: {}, messages: [],
  awaitingConfirmation: false, awaitingSubmissionNumber: false, pendingComplaintId: null,
};

function makeStub(overrides: Partial<ConversationState> = {}) {
  let state: ConversationState = { ...baseState, ...overrides };
  let resets = 0, tracks = 0;
  const mgr: CommandManager = {
    getState: () => ({ ...state }),
    reset: () => { resets++; state = { ...baseState }; },
    showHistory: () => 'Your recent complaints:\n#1 - Pothole',
    trackComplaints: async () => { tracks++; return 'Checking NYC Open Data...'; },
  };
  return { mgr, resets: () => resets, tracks: () => tracks };
}

describe('routeCliCommand', () => {
  it('handles quit, exit, help, ? and ignores non-command inputs', async () => {
    const { mgr } = makeStub({ currentComplaint: { type: 'pothole' } });
    for (const cmd of ['quit', 'EXIT']) assert.equal((await routeCliCommand(cmd, mgr, HELP_TEXT)).exit, true);
    for (const cmd of ['help', '?']) assert.deepEqual(await routeCliCommand(cmd, mgr, HELP_TEXT), { handled: true, output: HELP_TEXT });
    for (const input of ['submit', 'yes', 'confirm', 'edit', 'change', 'no', 'skip', 'later', 'pothole on 5th Ave']) {
      assert.deepEqual(await routeCliCommand(input, mgr, HELP_TEXT), { handled: false });
    }
  });

  it('handles idle cancel locally with zero LLM calls', async () => {
    let llmCalls = 0;
    const mgr = new ConversationManager(undefined, false, async () => { llmCalls++; return '{}'; });
    const res = await routeCliCommand('cancel', mgr, HELP_TEXT);
    assert.equal(res.handled, true);
    assert.ok(res.output?.toLowerCase().includes('nothing to cancel'));
    assert.equal(llmCalls, 0);
  });

  it('resets on cancel during gathering and delegates during confirmation/SR entry', async () => {
    const g = makeStub({ currentComplaint: { type: 'pothole' } });
    assert.equal((await routeCliCommand('cancel', g.mgr, HELP_TEXT)).handled, true);
    assert.equal(g.resets(), 1);
    for (const ov of [
      { currentComplaint: { type: 'pothole' as const }, awaitingConfirmation: true },
      { currentComplaint: { type: 'pothole' as const }, awaitingSubmissionNumber: true, pendingComplaintId: 1 },
    ]) {
      const s = makeStub(ov);
      assert.deepEqual(await routeCliCommand('cancel', s.mgr, HELP_TEXT), { handled: false });
      assert.equal(s.resets(), 0);
    }
  });

  it('allows read-only history in all states without mutating ConversationState', async () => {
    const states: Partial<ConversationState>[] = [
      {},
      { currentComplaint: { type: 'pothole' }, gatheredFields: { location: '5th Ave' } },
      { currentComplaint: { type: 'pothole' }, awaitingConfirmation: true },
      { currentComplaint: { type: 'pothole' }, awaitingSubmissionNumber: true, pendingComplaintId: 42 },
    ];
    for (const ov of states) {
      const { mgr, resets } = makeStub(ov);
      const before = mgr.getState();
      const res = await routeCliCommand('history', mgr, HELP_TEXT);
      assert.equal(res.handled, true);
      assert.ok(res.output?.includes('Your recent complaints'));
      assert.deepEqual(mgr.getState(), before);
      assert.equal(resets(), 0);
    }
  });

  it('runs track when idle and prints state-specific hints mid-complaint', async () => {
    const idle = makeStub();
    assert.ok((await routeCliCommand('track', idle.mgr, HELP_TEXT)).output?.includes('Checking NYC Open Data'));
    assert.equal(idle.tracks(), 1);

    const sr = makeStub({ currentComplaint: { type: 'pothole' }, awaitingSubmissionNumber: true, pendingComplaintId: 7 });
    const srRes = await routeCliCommand('track', sr.mgr, HELP_TEXT);
    assert.equal(sr.tracks(), 0);
    assert.ok(srRes.output?.includes('SR number') && srRes.output.includes('skip') && !srRes.output.toLowerCase().includes('cancel'));

    for (const ov of [
      { currentComplaint: { type: 'pothole' as const }, awaitingConfirmation: true },
      { currentComplaint: { type: 'pothole' as const } },
    ]) {
      const res = await routeCliCommand('track', makeStub(ov).mgr, HELP_TEXT);
      assert.equal(res.handled, true);
      assert.ok(res.output?.includes('cancel'));
    }
  });
});
