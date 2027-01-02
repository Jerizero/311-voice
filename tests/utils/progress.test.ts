import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { withProgress, progressLabelForMessage, type ProgressStream } from '../../src/utils/progress.js';
import type { ConversationState } from '../../src/complaints/types.js';

const originalLogLevel = process.env.LOG_LEVEL;
afterEach(() => {
  if (originalLogLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = originalLogLevel;
});

function createMockStream(isTTY: boolean): { stream: ProgressStream; chunks: string[] } {
  const chunks: string[] = [];
  return {
    chunks,
    stream: {
      isTTY,
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
    },
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const baseState: ConversationState = {
  currentComplaint: null,
  gatheredFields: {},
  messages: [],
  awaitingConfirmation: false,
  awaitingSubmissionNumber: false,
  pendingComplaintId: null,
};

describe('withProgress', () => {
  it('renders animated spinner on TTY, clears line on success, and stops timer', async () => {
    delete process.env.LOG_LEVEL;
    let onTick!: () => void;
    const ticked = new Promise<void>((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error('spinner did not tick within 2s')), 2000);
      onTick = () => {
        clearTimeout(guard);
        resolve();
      };
    });
    const chunks: string[] = [];
    const stream: ProgressStream = {
      isTTY: true,
      write(chunk: string) {
        chunks.push(chunk);
        if (chunks.length >= 2) onTick();
        return true;
      },
    };

    const result = await withProgress(
      'Thinking...',
      async () => {
        await ticked;
        return 'done';
      },
      { stream, intervalMs: 10, frames: ['-', '\\', '|', '/'] },
    );

    assert.equal(result, 'done');
    assert.ok(chunks.length >= 3, `expected initial + tick + clear writes, got ${chunks.length}`);
    assert.equal(chunks[0], '\r\x1b[K- Thinking...');
    assert.equal(chunks[1], '\r\x1b[K\\ Thinking...');
    assert.equal(chunks[chunks.length - 1], '\r\x1b[K');

    const countAfterFinish = chunks.length;
    await delay(30);
    assert.equal(chunks.length, countAfterFinish, 'timer must be cleared after completion');
  });

  it('clears spinner line and timer when task rejects', async () => {
    delete process.env.LOG_LEVEL;
    const { stream, chunks } = createMockStream(true);

    await assert.rejects(
      withProgress(
        'Checking NYC Open Data...',
        async () => {
          await delay(15);
          throw new Error('network failed');
        },
        { stream, intervalMs: 10, frames: ['*'] },
      ),
      /network failed/,
    );

    assert.ok(chunks.length >= 2);
    assert.equal(chunks[0], '\r\x1b[K* Checking NYC Open Data...');
    assert.equal(chunks[chunks.length - 1], '\r\x1b[K');

    const countAfterReject = chunks.length;
    await delay(30);
    assert.equal(chunks.length, countAfterReject, 'timer must be cleared after rejection');
  });

  it('skips ANSI output on non-TTY streams', async () => {
    delete process.env.LOG_LEVEL;
    const { stream, chunks } = createMockStream(false);

    const result = await withProgress('Thinking...', async () => 'piped', {
      stream,
      intervalMs: 10,
    });

    assert.equal(result, 'piped');
    assert.deepEqual(chunks, []);
  });

  it('skips ANSI output when LOG_LEVEL=debug is active on a TTY', async () => {
    process.env.LOG_LEVEL = 'debug';
    const { stream, chunks } = createMockStream(true);

    const result = await withProgress('Thinking...', async () => 'debug-run', {
      stream,
      intervalMs: 10,
    });

    assert.equal(result, 'debug-run');
    assert.deepEqual(chunks, []);
  });
});

describe('progressLabelForMessage', () => {
  it('returns null for synchronous SR submission turns', () => {
    const state: ConversationState = { ...baseState, awaitingSubmissionNumber: true };
    assert.equal(progressLabelForMessage(state, '311-00000001'), null);
    assert.equal(progressLabelForMessage(state, 'skip'), null);
  });

  it('returns Preparing handoff... for confirmation acceptance and null for local edits/cancels', () => {
    const state: ConversationState = { ...baseState, awaitingConfirmation: true };
    assert.equal(progressLabelForMessage(state, 'submit'), 'Preparing handoff...');
    assert.equal(progressLabelForMessage(state, 'YES'), 'Preparing handoff...');
    assert.equal(progressLabelForMessage(state, 'confirm'), 'Preparing handoff...');
    assert.equal(progressLabelForMessage(state, 'edit'), null);
    assert.equal(progressLabelForMessage(state, 'cancel'), null);
    assert.equal(progressLabelForMessage(state, 'no'), null);
    assert.equal(progressLabelForMessage(state, 'actually change address to 5th Ave'), 'Thinking...');
  });

  it('returns Thinking... for LLM turns and null for local cancel while gathering', () => {
    assert.equal(progressLabelForMessage(baseState, 'ice on sidewalk at 123 Main St'), 'Thinking...');
    const gathering: ConversationState = { ...baseState, currentComplaint: { type: 'snow-ice' } };
    assert.equal(progressLabelForMessage(gathering, 'it is on the sidewalk'), 'Thinking...');
    assert.equal(progressLabelForMessage(gathering, 'nevermind'), null);
  });

  it('returns null for cancel/nevermind even when no complaint is active', () => {
    assert.equal(progressLabelForMessage(baseState, 'cancel'), null);
    assert.equal(progressLabelForMessage(baseState, 'nevermind'), null);
    assert.equal(progressLabelForMessage(baseState, 'never mind'), null);
    assert.equal(progressLabelForMessage(baseState, '  CANCEL  '), null);
  });

  it('returns null for numeric location candidate selection while awaiting confirmation', () => {
    const withCandidates: ConversationState = {
      ...baseState,
      awaitingConfirmation: true,
      locationCandidates: [
        { originalInput: '100 Main St', formattedAddress: '100 Main St, Queens, NY', isStandardAddress: true, locationType: 'street_address' },
        { originalInput: '100 Main St', formattedAddress: '100 Main St, Staten Island, NY', isStandardAddress: true, locationType: 'street_address' },
      ],
    };
    assert.equal(progressLabelForMessage(withCandidates, '1'), null);
    assert.equal(progressLabelForMessage(withCandidates, ' 2 '), null);
    assert.equal(progressLabelForMessage(withCandidates, 'yes'), 'Preparing handoff...');
  });
});
