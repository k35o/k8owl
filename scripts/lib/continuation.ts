import { warning } from './actions.ts';
import { repairLiteralEscapes } from './escapes.ts';

type ReviewOutput = Record<string, any>;

const anchor = (comment: ReviewOutput): string =>
  [comment.path, comment.side ?? 'RIGHT', comment.start_line ?? '', comment.line].join(':');

/**
 * The first review pass's output with the continuation pass folded in. The
 * continuation read the diffs the first pass left unread and rewrote the
 * summary for the whole review, so its summary and unread list replace the
 * first pass's, and its findings are added except on lines the first pass
 * already commented on. Thread resolutions stay the first pass's.
 */
export function mergeContinuation(first: ReviewOutput, continuation: ReviewOutput | null): ReviewOutput {
  if (typeof continuation?.summary !== 'string' || !continuation.summary.trim()) return first;
  const comments: ReviewOutput[] = Array.isArray(first.comments) ? first.comments : [];
  const commented = new Set(comments.map(anchor));
  const added = (Array.isArray(continuation.comments) ? continuation.comments : []).filter(
    (comment: ReviewOutput) => !commented.has(anchor(comment)),
  );
  return { ...first, summary: continuation.summary, comments: [...comments, ...added], unread: continuation.unread };
}

/** The continuation pass's structured output; null when it did not run or broke. */
export function parseContinuation(raw: string | undefined): ReviewOutput | null {
  if (!raw) return null;
  try {
    return repairLiteralEscapes(JSON.parse(raw) as ReviewOutput);
  } catch (error) {
    warning(`Ignoring malformed CONTINUATION_OUTPUT: ${(error as Error).message}`);
    return null;
  }
}
