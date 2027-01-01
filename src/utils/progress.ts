import type { ConversationState } from '../complaints/types.js';

export interface ProgressStream {
  isTTY?: boolean;
  write(chunk: string): boolean | void;
}

export interface ProgressOptions {
  stream?: ProgressStream;
  intervalMs?: number;
  frames?: readonly string[];
}

const DEFAULT_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const DEFAULT_INTERVAL_MS = 80;
const CLEAR_LINE = '\r\x1b[K';

function isDebugLoggingActive(): boolean {
  return (process.env.LOG_LEVEL || 'info').toLowerCase() === 'debug';
}

/**
 * Runs an async task with a single-line animated spinner on TTY streams.
 * Skips ANSI output when the stream is not a TTY or when debug logging is active.
 */
export async function withProgress<T>(
  label: string,
  task: () => Promise<T>,
  options: ProgressOptions = {},
): Promise<T> {
  const stream = options.stream ?? process.stderr;
  if (!stream.isTTY || isDebugLoggingActive()) {
    return await task();
  }

  const frames = options.frames && options.frames.length > 0 ? options.frames : DEFAULT_FRAMES;
  const intervalMs = options.intervalMs && options.intervalMs > 0 ? options.intervalMs : DEFAULT_INTERVAL_MS;

  let frameIndex = 0;
  const render = () => {
    const frame = frames[frameIndex % frames.length];
    frameIndex += 1;
    stream.write(`${CLEAR_LINE}${frame} ${label}`);
  };

  render();
  const timer = setInterval(render, intervalMs);
  timer.unref?.();

  try {
    return await task();
  } finally {
    clearInterval(timer);
    stream.write(CLEAR_LINE);
  }
}

/**
 * Returns the spinner label for a user turn, or null for synchronous local turns.
 */
export function progressLabelForMessage(state: ConversationState, input: string): string | null {
  if (state.awaitingSubmissionNumber) {
    return null;
  }

  const lower = input.trim().toLowerCase();

  if (state.awaitingConfirmation) {
    if ((state.locationCandidates?.length ?? 0) > 1 && /^\d+$/.test(lower)) {
      return null;
    }
    if (lower === 'submit' || lower === 'yes' || lower === 'confirm') {
      return 'Preparing handoff...';
    }
    if (
      lower === 'edit' ||
      lower === 'change' ||
      lower === 'cancel' ||
      lower === 'no' ||
      lower === 'nevermind' ||
      lower === 'never mind'
    ) {
      return null;
    }
    return 'Thinking...';
  }

  if (lower === 'cancel' || lower === 'nevermind' || lower === 'never mind') {
    return null;
  }

  return 'Thinking...';
}
