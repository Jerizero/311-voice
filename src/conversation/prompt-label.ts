import { getTemplate, isValidComplaintType } from '../complaints/templates/index.js';
import type { ConversationState } from '../complaints/types.js';

// The prompt says what the app is waiting for, so the user always knows the next move.
export function promptLabel(state: ConversationState): string {
  const pendingChoice = state.pendingCandidateChoices?.[0];
  if (pendingChoice) return `pick 1-${pendingChoice.candidates.length}, or skip> `;
  if (state.awaitingSubmissionNumber) return 'SR number, or skip> ';
  if (state.awaitingConfirmation) return 'yes / edit / cancel> ';
  const type = state.currentComplaint?.type;
  if (isValidComplaintType(type)) return `${getTemplate(type).displayName}> `;
  return '> ';
}
