import type { ConversationState } from '../complaints/types.js';
import { ConversationManager, parseDraftCommand } from './manager.js';
import { promptLabel } from './prompt-label.js';
import { withProgress } from '../utils/progress.js';

export interface CommandResult {
  handled: boolean;
  output?: string;
  exit?: boolean;
}

function blockedHint(state: ConversationState): string {
  const label = promptLabel(state).slice(0, -2);
  if (state.awaitingSubmissionNumber) {
    return `Paste the SR number to finish logging this complaint, or type "skip" to save it as a draft. (${label})`;
  }
  if (state.awaitingConfirmation) {
    return `Finish this complaint first ("yes" to submit, "edit" to change, or "cancel" to drop it). (${label})`;
  }
  return `Finish this complaint first, or type cancel. (${label})`;
}

/** Route direct CLI commands before falling through to ConversationManager.processMessage(). */
export async function routeCliCommand(
  input: string,
  manager: ConversationManager,
  helpText: string,
): Promise<CommandResult> {
  const trimmed = input.trim();
  if (!trimmed) return { handled: true };

  const cmd = trimmed.toLowerCase();
  if (cmd === 'quit' || cmd === 'exit') return { handled: true, output: 'Goodbye!', exit: true };
  if (cmd === 'help' || cmd === '?') return { handled: true, output: helpText };
  if (cmd === 'history') return { handled: true, output: manager.showHistory() };

  const state = manager.getState();
  const gathering =
    state.currentComplaint !== null && !state.awaitingConfirmation && !state.awaitingSubmissionNumber;
  const midComplaint = gathering || state.awaitingConfirmation || state.awaitingSubmissionNumber;

  if (cmd === 'cancel') {
    if (!midComplaint) return { handled: true, output: 'Nothing to cancel. What would you like to report?' };
    if (gathering) {
      manager.reset();
      return { handled: true, output: 'Dropped. What would you like to report?' };
    }
    return { handled: false };
  }

  const draftCmd = parseDraftCommand(trimmed, { idle: !midComplaint });
  const isUnlinkCmd = cmd === 'unlink' || cmd.startsWith('unlink ');
  const isEditForCurrent =
    draftCmd?.type === 'edit' &&
    draftCmd.id === undefined &&
    (state.awaitingConfirmation || state.awaitingSubmissionNumber);

  if (
    midComplaint &&
    (cmd === 'track' ||
      isUnlinkCmd ||
      draftCmd?.type === 'resume' ||
      (draftCmd?.type === 'edit' && !isEditForCurrent))
  ) {
    return { handled: true, output: blockedHint(state) };
  }

  if (isUnlinkCmd) {
    const match = trimmed.match(/^unlink\s+#?(\d+)$/i);
    const output = match
      ? manager.unlinkComplaint(Number(match[1]))
      : 'Usage: unlink <id> (e.g. "unlink 1"). Type "history" to see complaint IDs.';
    return { handled: true, output };
  }
  if (cmd === 'track') {
    return {
      handled: true,
      output: await withProgress('Checking NYC Open Data...', () => manager.trackComplaints()),
    };
  }
  if (draftCmd && !isEditForCurrent) {
    if (draftCmd.type === 'usage') return { handled: true, output: draftCmd.message };
    if (draftCmd.type === 'resume') return { handled: true, output: await manager.resumeDraft(draftCmd.id) };
    if (draftCmd.type === 'edit') return { handled: true, output: await manager.editDraft(draftCmd.id) };
    if (draftCmd.type === 'log') return { handled: true, output: manager.logDraftSubmission(draftCmd.id, draftCmd.srInput) };
    if (draftCmd.type === 'delete') return { handled: true, output: manager.deleteDraft(draftCmd.id) };
  }
  return { handled: false };
}
