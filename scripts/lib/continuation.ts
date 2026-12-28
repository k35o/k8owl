import { warning } from './actions.ts';
import { repairLiteralEscapes } from './escapes.ts';

type ReviewOutput = Record<string, any>;

const anchor = (comment: ReviewOutput): string =>
  [comment.path, comment.side ?? 'RIGHT', comment.start_line ?? '', comment.line].join(':');

const riskKey = (risk: ReviewOutput): string => [risk.kind, risk.dependency].join(':');

/**
 * The first review pass's output with the continuation pass folded in. The
 * continuation read the diffs the first pass left unread and rewrote the
 * summary for the whole review, so its summary and unread list replace the
 * first pass's, and its findings are added except on lines the first pass
 * already commented on. Update risks add up, and
 * count as not assessed when either pass left them out. Thread
 * resolutions stay the first pass's.
 */
export function mergeContinuation(first: ReviewOutput, continuation: ReviewOutput | null): ReviewOutput {
  if (typeof continuation?.summary !== 'string' || !continuation.summary.trim()) return first;
  const comments: ReviewOutput[] = Array.isArray(first.comments) ? first.comments : [];
  const commented = new Set(comments.map(anchor));
  const added = (Array.isArray(continuation.comments) ? continuation.comments : []).filter(
    (comment: ReviewOutput) => !commented.has(anchor(comment)),
  );
  const { update_risks: firstRisks, ...rest } = first;
  const merged = { ...rest, summary: continuation.summary, comments: [...comments, ...added], unread: continuation.unread };
  // A pass that left the risks out did not assess them, so the review as a whole did not either.
  if (!Array.isArray(firstRisks) || !Array.isArray(continuation.update_risks)) return merged;
  const known = new Set(firstRisks.map(riskKey));
  return {
    ...merged,
    update_risks: [...firstRisks, ...continuation.update_risks.filter((risk: ReviewOutput) => !known.has(riskKey(risk)))],
  };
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
