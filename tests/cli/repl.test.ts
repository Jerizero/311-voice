import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { runRepl, type ReplManager } from '../../src/cli/repl.js';
import type { ConversationState } from '../../src/complaints/types.js';

const idleState: ConversationState = {
  currentComplaint: null, gatheredFields: {}, messages: [],
  awaitingConfirmation: false, awaitingSubmissionNumber: false, pendingComplaintId: null,
};

function createHarness(overrides: Partial<ReplManager> = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let out = '', err = '', closeCalls = 0;
  output.on('data', (c) => { out += c.toString(); });
  errorOutput.on('data', (c) => { err += c.toString(); });
  const calls: string[] = [];
  const manager: ReplManager = {
    getState: () => idleState,
    reset: () => { calls.push('reset'); },
    unlinkComplaint: (id) => (calls.push(`unlink:${id}`), `unlinked #${id}`),
    trackComplaints: async () => (calls.push('track'), 'tracked'),
    showHistory: () => (calls.push('history'), 'history-list'),
    resumeDraft: async (id) => (calls.push(`resume:${id ?? ''}`), `resumed ${id ?? 'latest'}`),
    logDraftSubmission: (id, sr) => (calls.push(`log:${id}:${sr}`), `logged ${id} ${sr}`),
    deleteDraft: (id) => (calls.push(`delete:${id}`), `deleted ${id}`),
    processMessage: async (msg) => (calls.push(`msg:${msg}`), `reply:${msg}`),
    ...overrides,
  };
  return {
    input, calls,
    get out() { return out; },
    get err() { return err; },
    get closeCalls() { return closeCalls; },
    run: () => runRepl({ manager, input, output, errorOutput, helpText: 'HELP_DOC', onClose: () => { closeCalls += 1; } }),
  };
}

const count = (text: string, sub: string) => text.split(sub).length - 1;

describe('runRepl', () => {
  it('processes piped multi-line input sequentially until EOF and shuts down once', async () => {
    const h = createHarness();
    h.input.end('\nhelp\n?\nhistory\ntrack\nunlink\nunlink #3\nresume 2\nlog 2 311-27497400\nlog 2 311- 27497400\ndelete 2\npothole on 5th\n');
    await h.run();
    assert.deepEqual(h.calls, ['history', 'track', 'unlink:3', 'resume:2', 'log:2:311-27497400', 'delete:2', 'msg:pothole on 5th']);
    assert.equal(count(h.out, 'HELP_DOC'), 2);
    assert.match(h.out, /Usage: unlink <id>/);
    assert.match(h.out, /Usage: log <id> <sr>/);
    assert.match(h.out, /reply:pothole on 5th/);
    assert.equal(count(h.out, 'Goodbye!'), 1);
    assert.equal(h.closeCalls, 1);
  });

  it('processes buffered lines when EOF arrives during an awaited turn', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const h = createHarness({
      processMessage: async (msg) => {
        if (msg === 'first') await gate;
        return `done:${msg}`;
      },
    });
    h.input.write('first\nsecond\n');
    const done = h.run();
    await new Promise((r) => setTimeout(r, 10));
    h.input.end();
    release();
    await done;
    assert.match(h.out, /done:first/);
    assert.match(h.out, /done:second/);
    assert.equal(count(h.out, 'Goodbye!'), 1);
    assert.equal(h.closeCalls, 1);
  });

  it('exits cleanly on quit and exit without duplicate shutdown when EOF follows', async () => {
    for (const word of ['quit', 'exit']) {
      const h = createHarness();
      h.input.end(`${word}\nhistory\n`);
      await h.run();
      assert.deepEqual(h.calls, []);
      assert.equal(count(h.out, 'Goodbye!'), 1);
      assert.equal(h.closeCalls, 1);
    }
  });

  it('handles SIGINT, repeated SIGINT, and SIGTERM cleanly without leaking listeners', async () => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
      const h = createHarness();
      const done = h.run();
      process.emit(signal, signal);
      process.emit(signal, signal);
      await done;
      assert.equal(count(h.out, 'Goodbye!'), 1);
      assert.equal(h.closeCalls, 1);
      assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')], before);
    }
  });

  it('shuts down cleanly when SIGINT arrives during a pending async request', async () => {
    let resolveTrack!: (v: string) => void;
    const h = createHarness({ trackComplaints: () => new Promise<string>((r) => { resolveTrack = r; }) });
    const beforeInt = process.listenerCount('SIGINT');
    const done = h.run();
    h.input.write('track\n');
    await new Promise((r) => setTimeout(r, 10));
    process.emit('SIGINT', 'SIGINT');
    resolveTrack('late-result');
    await done;
    assert.equal(h.closeCalls, 1);
    assert.equal(count(h.out, 'Goodbye!'), 1);
    assert.doesNotMatch(h.out, /late-result/);
    assert.equal(process.listenerCount('SIGINT'), beforeInt);
  });

  it('enforces mid-complaint guards, cancel while gathering, and error reporting', async () => {
    let state: ConversationState = { ...idleState, currentComplaint: { type: 'pothole' } };
    const h = createHarness({
      getState: () => state,
      reset: () => { state = idleState; },
      trackComplaints: async () => { throw new Error('track-boom'); },
      resumeDraft: async () => { throw 'non-error'; },
      processMessage: async (msg) => { throw msg === 'err' ? new Error('msg-boom') : 'weird'; },
    });
    h.input.end('track\nhistory\nunlink 1\nresume 1\ncancel\ntrack\nresume 1\nerr\nother\n');
    await h.run();
    assert.equal(count(h.out, 'Finish this complaint first, or type cancel. (Pothole)'), 3);
    assert.match(h.out, /history-list/);
    assert.match(h.out, /Dropped\. What would you like to report\?/);
    assert.match(h.err, /❌ Error: track-boom/);
    assert.match(h.err, /❌ Error: msg-boom/);
    assert.equal(count(h.err, '❌ An unexpected error occurred'), 2);
  });
});
