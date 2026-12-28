// Shared shapes crossing file boundaries. GitHub API payloads are typed
// loosely (only the fields we actually touch) — mirroring the full REST/
// GraphQL schema here would be maintenance without safety.

export type Severity = 'critical' | 'warning' | 'suggestion';

export type Language = 'ja' | 'en';

export interface K8owlConfig {
  instructions: string;
  extraPrompt: string;
  language: 'auto' | Language;
  approve: boolean;
  minSeverity: Severity;
  model: string;
  reviewDrafts: boolean;
  ignore: string[];
}

/**
 * The configuration every script after gate.ts reads: `auto` is already
 * resolved against the PR, so the prompts and the fixed text k8owl posts agree
 * on one language.
 */
export type ReviewConfig = Omit<K8owlConfig, 'language'> & { language: Language };

/** One element of the structured review output's `comments[]`. */
export interface ReviewFinding {
  path: string;
  line: number;
  side: 'RIGHT' | 'LEFT';
  start_line?: number;
  start_side?: 'RIGHT' | 'LEFT';
  severity: Severity;
  confidence: number;
  body: string;
  suggestion?: string;
}

export interface UnreadEntry {
  path: string;
  reason: string;
}

/** A dependency update that a person has to look at before it is merged. */
export interface UpdateRisk {
  kind: 'breaking' | 'large';
  dependency: string;
  reason: string;
}

export interface ThreadComment {
  author: string;
  isBot: boolean;
  body: string;
}

export interface ThreadSummary {
  id: string;
  rootId: number | null;
  path: string;
  line: number | null;
  isResolved: boolean;
  resolvedByOther: boolean;
  resolutionAccepted: boolean;
  isOutdated: boolean;
  byK8owl: boolean;
  severity: Severity | null;
  repliesTruncated: boolean;
  comments: ThreadComment[];
}

export interface ReviewSummaryEntry {
  author: string;
  isBot: boolean;
  state: string;
  body: string;
}

export interface ChangedFileEntry {
  filename: string;
  previousFilename?: string;
  status: string;
  additions: number;
  deletions: number;
  hasPatch: boolean;
}

/** What changed in the PR's own diff since the last review. */
export interface ChangedSinceReview {
  /** Holds the `<path>.diff` of every file below that has a patch. */
  deltaDir: string;
  /**
   * Files the PR changed since then; their patch is the interdiff. null when
   * the whole PR has to be read again.
   */
  changed: { filename: string; hasPatch: boolean }[] | null;
  /** Files that changed since then and are not in the PR's diff under that name. */
  left: { filename: string; hasPatch: boolean }[];
  /** What the patches of `left` show: the change since the last review, or the diff it saw. */
  leftPatch: 'interdiff' | 'reviewed';
}

export interface LinkedIssue {
  number: number;
  title: string;
  body: string;
}

export interface UpstreamCommit {
  sha: string;
  message: string;
}

/** A `uses:` reference moved to another commit with its version comment unchanged. */
export interface DigestRange {
  /** `owner/name` of the action or reusable workflow. */
  repo: string;
  from: string;
  to: string;
}

export interface DigestUpdate extends DigestRange {
  /** null when the compare API could not be read (a private repository, an unreachable commit). */
  compare: {
    status: string;
    totalCommits: number;
    /** The newest commits of the range, oldest first. */
    commits: UpstreamCommit[];
  } | null;
}

/** collect-context.ts output consumed by build-review-prompt.ts. */
export interface ReviewContext {
  botName: string;
  threads: ThreadSummary[];
  droppedThreads: number;
  reviews: ReviewSummaryEntry[];
  issueComments: ThreadComment[];
  lastReviewedSha: string | null;
  sameAsLastReview: boolean;
  /** null without a last review to compare with, and when neither the commit nor the diff changed. */
  changedSinceLastReview: ChangedSinceReview | null;
  /** Files known to have changed since the last review, through the PR or its base; null when it could not be compared. */
  touchedSinceLastReview: string[] | null;
  /** Files the last review could not read through that are still in the diff. */
  previouslyUnread?: string[];
  diffDir: string;
  /** Every changed file, one per line, for when the prompt lists only some. */
  changedFilesPath: string;
  changedFiles: ChangedFileEntry[];
  linkedIssues?: LinkedIssue[];
  commitMessages?: string[];
  digestUpdates?: DigestUpdate[];
  baseSha?: string;
  diffFingerprint?: string;
}

/** What the newest k8owl review recorded in its meta marker. */
export interface LastReviewMeta {
  sha: string;
  /** The PR's base commit then: that review saw the diff `base...sha`. */
  base: string | null;
  diff: string | null;
  state: string;
  /** 🔴/🟡 findings that review posted only in its body, so no thread tracks them. */
  unthreadedFindings: number | null;
  /** Files that review could not read through; null when it did not record them. */
  unread: string[] | null;
  /** Update risks that review found; null when it did not assess them (not a Renovate PR). */
  updateRisks: number | null;
}
