import fs from 'node:fs';
import path from 'node:path';

import { warning } from './actions.ts';
import { matchesAnyGlob } from './glob.ts';
import { MESSAGES } from './messages.ts';
import type { Language, ReviewContext, UnreadEntry } from './types.ts';

/** A file this review covers. */
export interface FileToReview {
  path: string;
  /**
   * What the session is asked to read: the file's diff in the PR, the
   * interdiff since the last review, or, for a file that left the PR, its
   * patch in `changedSinceLastReview.left`.
   */
  kind: 'diff' | 'interdiff' | 'left';
  /** Diff files that cover it, the one to ask for first; empty when GitHub sent no patch. */
  diffs: string[];
}

/** A file whose diff the review session has to read: any one of `diffs`, to the last line. */
export interface RequiredRead {
  path: string;
  diffs: [string, ...string[]];
}

type Coverage = Map<string, Set<number>>;

const record = (value: unknown): Record<string, any> | null =>
  value && typeof value === 'object' ? (value as Record<string, any>) : null;

function contentBlocks(message: unknown): Record<string, any>[] {
  const content = record(record(message)?.message)?.content;
  return Array.isArray(content) ? content.map(record).filter((block) => block !== null) : [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
}

/**
 * The messages of every review session log in `dir` (claude-execution-output.json
 * copies), concatenated. null when there is none, so that every diff the review
 * had to read counts as unread.
 */
export function loadExecutionLogs(dir: string | undefined): unknown[] | null {
  const names = dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort() : [];
  const messages: unknown[] = [];
  let loaded = 0;
  for (const name of names) {
    try {
      const log: unknown = JSON.parse(fs.readFileSync(path.join(dir!, name), 'utf8'));
      if (Array.isArray(log)) {
        messages.push(...log);
        loaded += 1;
      } else {
        warning(`Execution log ${name} is not a message array; ignoring it.`);
      }
    } catch (error) {
      warning(`Could not parse execution log ${name}: ${(error as Error).message}`);
    }
  }
  if (loaded === 0) {
    warning('No execution log of the review sessions; every diff they had to read counts as unread.');
    return null;
  }
  return messages;
}

/** Lines of a diff file as `Read` numbers them, without the empty one after the final newline. */
export function countLines(file: string): number {
  if (!fs.existsSync(file)) return 0;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  return lines.at(-1) === '' ? lines.length - 1 : lines.length;
}

/** Claude's `unread[]`, kept to changed files outside `ignore`, one entry per path. */
export function filterUnread(raw: unknown, diffPaths: ReadonlySet<string>, ignore: string[]): UnreadEntry[] {
  if (!Array.isArray(raw)) return [];
  const unread = new Map<string, UnreadEntry>();
  for (const entry of raw) {
    const filePath = typeof entry?.path === 'string' ? entry.path : '';
    if (!diffPaths.has(filePath) || matchesAnyGlob(filePath, ignore) || unread.has(filePath)) continue;
    unread.set(filePath, { path: filePath, reason: String(entry.reason ?? '').trim() });
  }
  return [...unread.values()];
}

/**
 * Line numbers of each file that the session saw through successful `Read`
 * calls, from the message array in claude-execution-output.json. Keyed by
 * resolved path.
 */
export function readCoverage(messages: readonly unknown[]): Coverage {
  const readPaths = new Map<string, string>();
  for (const message of messages) {
    for (const block of contentBlocks(message)) {
      if (block.type === 'tool_use' && block.name === 'Read' && typeof block.input?.file_path === 'string') {
        readPaths.set(String(block.id), path.resolve(block.input.file_path));
      }
    }
  }
  const coverage: Coverage = new Map();
  for (const message of messages) {
    for (const block of contentBlocks(message)) {
      if (block.type !== 'tool_result' || block.is_error === true) continue;
      const filePath = readPaths.get(String(block.tool_use_id));
      if (!filePath) continue;
      const seen = coverage.get(filePath) ?? new Set<number>();
      // Read prints each line as `<number>\t<text>` (older CLIs used `→`);
      // anything else in the result is a note the CLI appended.
      for (const line of resultText(block.content).split('\n')) {
        const match = /^\s*(\d+)(?:\t|→)/.exec(line);
        if (match) seen.add(Number(match[1]));
      }
      coverage.set(filePath, seen);
    }
  }
  return coverage;
}

/**
 * The files this review has to cover itself. Files the last review read and
 * whose diff did not change since are left out: its unread list already says
 * which files it did not read.
 */
export function filesToReview(context: ReviewContext, ignore: string[]): FileToReview[] {
  const since = context.changedSinceLastReview;
  const previouslyUnread = new Set(context.previouslyUnread ?? []);
  const isWhole = context.lastReviewedSha === null || since?.changed === null;
  const diffIn = (dir: string, file: { filename: string; hasPatch: boolean }): string[] =>
    file.hasPatch ? [path.resolve(dir, `${file.filename}.diff`)] : [];
  const interdiffs = new Map(since?.changed?.map((file) => [file.filename, diffIn(since.deltaDir, file)]));

  const inPr = context.changedFiles
    .filter((file) => isWhole || previouslyUnread.has(file.filename) || interdiffs.has(file.filename))
    .map((file): FileToReview => {
      const diff = diffIn(context.diffDir, file);
      const interdiff = interdiffs.get(file.filename) ?? [];
      const needsWholeDiff = previouslyUnread.has(file.filename) && diff.length > 0;
      return interdiff.length === 0 || needsWholeDiff
        ? { path: file.filename, kind: 'diff', diffs: diff }
        : { path: file.filename, kind: 'interdiff', diffs: [...interdiff, ...diff] };
    });
  const left = since?.left.map((file): FileToReview => ({
    path: file.filename,
    kind: 'left',
    diffs: diffIn(since.deltaDir, file),
  }));
  return [...inPr, ...(left ?? [])].filter((file) => !matchesAnyGlob(file.path, ignore));
}

/** The files to review whose reading the execution log can show: those with a diff. */
export function requiredReads(context: ReviewContext, ignore: string[]): RequiredRead[] {
  return filesToReview(context, ignore).flatMap(({ path: filePath, diffs: [first, ...rest] }) =>
    first === undefined ? [] : [{ path: filePath, diffs: [first, ...rest] }],
  );
}

/** Required diffs the execution log shows were not read to the last line. */
export function unreadFromLog({
  required,
  coverage,
  countLines,
  language,
}: {
  required: RequiredRead[];
  coverage: Coverage | null;
  countLines: (file: string) => number;
  language: Language;
}): UnreadEntry[] {
  const text = MESSAGES[language];
  if (!coverage) return required.map((entry) => ({ path: entry.path, reason: text.unreadNoLog }));
  const seenOf = (file: string, total: number) => {
    const seen = coverage.get(path.resolve(file));
    let count = 0;
    for (let line = 1; line <= total; line += 1) if (seen?.has(line)) count += 1;
    return count;
  };
  const readThrough = (file: string) => {
    const total = countLines(file);
    return total > 0 && seenOf(file, total) === total;
  };

  const unread: UnreadEntry[] = [];
  for (const { path: filePath, diffs } of required) {
    if (diffs.some(readThrough)) continue;
    const total = countLines(diffs[0]);
    const seen = seenOf(diffs[0], total);
    unread.push({
      path: filePath,
      reason: seen === 0 ? text.unreadNotOpened : text.unreadPartly(seen, total),
    });
  }
  return unread;
}

/** Claude's own report first; for a file both name, Claude's reason is kept. */
export function mergeUnread(reported: UnreadEntry[], detected: UnreadEntry[]): UnreadEntry[] {
  const named = new Set(reported.map((entry) => entry.path));
  return [...reported, ...detected.filter((entry) => !named.has(entry.path))];
}
