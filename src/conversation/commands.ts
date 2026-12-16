import type { ConversationState } from '../complaints/types.js';
import { promptLabel } from './prompt-label.js';

export interface CommandManager {
  getState(): ConversationState;
  reset(): void;
  showHistory(): string;
  trackComplaints(): Promise<string>;
}

export interface CommandResult {
  handled: boolean;
  output?: string;
  exit?: boolean;
}

/** Route direct one-word CLI commands without calling the LLM. */
export async function routeCliCommand(
  input: string,
  manager: CommandManager,
  helpText: string
): Promise<CommandResult> {
  const cmd = input.trim().toLowerCase();
  if (cmd === 'quit' || cmd === 'exit') return { handled: true, output: 'Goodbye!', exit: true };
  if (cmd === 'help' || cmd === '?') return { handled: true, output: helpText };
  if (cmd === 'history') return { handled: true, output: manager.showHistory() };

  const state = manager.getState();
  const gathering = state.currentComplaint !== null && !state.awaitingConfirmation && !state.awaitingSubmissionNumber;
  const idle = state.currentComplaint === null && !state.awaitingConfirmation && !state.awaitingSubmissionNumber;

  if (cmd === 'cancel') {
    if (idle) return { handled: true, output: 'Nothing to cancel right now.' };
    if (gathering) {
      manager.reset();
      return { handled: true, output: 'Dropped. What would you like to report?' };
    }
    return { handled: false };
  }

  if (cmd === 'track') {
    const label = promptLabel(state).slice(0, -2);
    if (state.awaitingSubmissionNumber) {
      return { handled: true, output: `Paste your SR number first, or type "skip" to save this as a draft. (${label})` };
    }
    if (state.awaitingConfirmation) {
      return { handled: true, output: `Confirm or edit this complaint first, or type "cancel" to drop it. (${label})` };
    }
    if (gathering) {
      return { handled: true, output: `Finish this complaint first, or type "cancel" to drop it. (${label})` };
    }
    return { handled: true, output: await manager.trackComplaints() };
  }

  return { handled: false };
}
