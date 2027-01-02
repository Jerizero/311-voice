import { createInterface } from 'node:readline';
import type { ConversationManager } from '../conversation/manager.js';
import { routeCliCommand } from '../conversation/commands.js';
import { promptLabel } from '../conversation/prompt-label.js';
import { withProgress, progressLabelForMessage } from '../utils/progress.js';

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
  routeCommand?: typeof routeCliCommand;
}

export async function runRepl({
  manager,
  input,
  output,
  errorOutput = output,
  helpText = '',
  onClose,
  routeCommand = routeCliCommand,
}: RunReplOptions): Promise<void> {
  const rl = createInterface({ input, output });
  let rlClosed = false;
  let shuttingDown = false;

  const writeOut = (text: string) => output.write(`${text}\n`);
  const writeErr = (text: string) => errorOutput.write(`${text}\n`);

  rl.on('close', () => {
    rlClosed = true;
  });

  const handleSignal = () => {
    shutdown();
  };

  const shutdown = (emitGoodbye = true) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
    rl.off('SIGINT', handleSignal);
    if (emitGoodbye) {
      output.write('\nGoodbye!\n');
    }
    if (!rlClosed) rl.close();
    onClose?.();
  };

  const showPrompt = () => {
    if (shuttingDown || rlClosed) return;
    rl.setPrompt('\n' + promptLabel(manager.getState()));
    rl.prompt();
  };

  rl.on('SIGINT', handleSignal);
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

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

      try {
        const result = await routeCommand(trimmed, manager as ConversationManager, helpText);
        if (shuttingDown) break;

        if (result.handled) {
          if (result.output) {
            writeOut(result.output === helpText ? helpText : '\n' + result.output);
          }
          if (result.exit) {
            shutdown(!result.output);
            break;
          }
          showPrompt();
          continue;
        }

        const progressLabel = progressLabelForMessage(manager.getState(), trimmed);
        const response = progressLabel
          ? await withProgress(progressLabel, () => manager.processMessage(trimmed), { stream: errorOutput })
          : await manager.processMessage(trimmed);
        if (shuttingDown) break;
        writeOut('\n' + response);
      } catch (error) {
        if (shuttingDown) break;
        if (error instanceof Error) {
          writeErr(`\n❌ Error: ${error.message}`);
        } else {
          writeErr('\n❌ An unexpected error occurred');
        }
      }

      if (shuttingDown) break;
      showPrompt();
    }
  } finally {
    shutdown();
  }
}
