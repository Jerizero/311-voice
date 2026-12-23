import { createInterface } from 'node:readline';
import type { ConversationManager } from '../conversation/manager.js';
import { parseDraftCommand } from '../conversation/manager.js';
import { promptLabel } from '../conversation/prompt-label.js';

export type ReplManager = Pick<
  ConversationManager,
  'getState' | 'reset' | 'unlinkComplaint' | 'trackComplaints' | 'showHistory' | 'resumeDraft' | 'logDraftSubmission' | 'deleteDraft' | 'processMessage'
>;

export interface RunReplOptions {
  manager: ReplManager;
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  helpText?: string;
  onClose?: () => void;
}

export async function runRepl({
  manager,
  input,
  output,
  errorOutput = output,
  helpText = '',
  onClose,
}: RunReplOptions): Promise<void> {
  const rl = createInterface({ input, output });
  let rlClosed = false;
  let shuttingDown = false;

  const writeOut = (text: string) => output.write(`${text}\n`);
  const writeErr = (text: string) => errorOutput.write(`${text}\n`);

  rl.on('close', () => {
    rlClosed = true;
  });

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    rl.off('SIGINT', shutdown);
    output.write('\nGoodbye!\n');
    if (!rlClosed) rl.close();
    onClose?.();
  };

  const showPrompt = () => {
    if (shuttingDown || rlClosed) return;
    rl.setPrompt('\n' + promptLabel(manager.getState()));
    rl.prompt();
  };

  const runAsync = async (fn: () => Promise<string>, unexpectedFallback = false) => {
    try {
      const res = await fn();
      if (!shuttingDown) writeOut('\n' + res);
    } catch (error) {
      if (shuttingDown) return;
      if (error instanceof Error) {
        writeErr(`\n❌ Error: ${error.message}`);
      } else {
        writeErr(unexpectedFallback ? '\n❌ An unexpected error occurred' : '\n❌ Error: unknown');
      }
    }
  };

  rl.on('SIGINT', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Subscribe before prompting so pre-buffered piped lines are queued instead of dropped.
  const lines = rl[Symbol.asyncIterator]();
  showPrompt();

  try {
    for await (const rawLine of lines) {
      if (shuttingDown) break;
      const trimmed = rawLine.trim();
      if (!trimmed) {
        showPrompt();
        continue;
      }

      const cmd = trimmed.toLowerCase();
      if (cmd === 'quit' || cmd === 'exit') {
        shutdown();
        break;
      }

      const state = manager.getState();
      const gathering =
        state.currentComplaint !== null && !state.awaitingConfirmation && !state.awaitingSubmissionNumber;
      const midComplaint = gathering || state.awaitingConfirmation || state.awaitingSubmissionNumber;

      if (cmd === 'help' || cmd === '?') {
        writeOut(helpText);
      } else if (gathering && cmd === 'cancel') {
        manager.reset();
        writeOut('\nDropped. What would you like to report?');
      } else {
        const draftCmd = parseDraftCommand(trimmed);
        const isUnlinkCmd = cmd === 'unlink' || cmd.startsWith('unlink ');

        if (midComplaint && (cmd === 'track' || cmd === 'history' || isUnlinkCmd || draftCmd?.type === 'resume')) {
          writeOut(`\nFinish this complaint first, or type cancel. (${promptLabel(state).slice(0, -2)})`);
        } else if (isUnlinkCmd) {
          const match = trimmed.match(/^unlink\s+#?(\d+)$/i);
          writeOut(
            match
              ? '\n' + manager.unlinkComplaint(Number(match[1]))
              : '\nUsage: unlink <id> (e.g. "unlink 1"). Type "history" to see complaint IDs.'
          );
        } else if (cmd === 'track') {
          await runAsync(() => manager.trackComplaints());
        } else if (cmd === 'history') {
          writeOut('\n' + manager.showHistory());
        } else if (draftCmd) {
          if (draftCmd.type === 'usage') writeOut('\n' + draftCmd.message);
          else if (draftCmd.type === 'resume') await runAsync(() => manager.resumeDraft(draftCmd.id));
          else if (draftCmd.type === 'log') writeOut('\n' + manager.logDraftSubmission(draftCmd.id, draftCmd.srInput));
          else if (draftCmd.type === 'delete') writeOut('\n' + manager.deleteDraft(draftCmd.id));
        } else {
          await runAsync(() => manager.processMessage(trimmed), true);
        }
      }

      if (shuttingDown) break;
      showPrompt();
    }
  } finally {
    shutdown();
  }
}
