// Re-check the approval conditions, or a Renovate PR's auto-merge conditions,
// without a new model run.
//
// Required env: REPO, PR_NUMBER, BOT_NAME, CONFIG
// Optional env: RUN_URL, K8OWL_REF

import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  diffFingerprint,
  extractLastReviewMeta,
  fetchReviews,
  fetchThreads,
  summarizeThreads,
} from './collect-context.ts';
import { notice, setOutputs } from './lib/actions.ts';
import {
  countChangedLines,
  countOpenBlockingThreads,
  countOpenOtherThreads,
  decideApproval,
  decideAutoMerge,
  isOwnerAuthored,
  LARGE_LABEL,
} from './lib/approval.ts';
import { requireEnv } from './lib/env.ts';
import { ghJson, ghPaginate } from './lib/gh.ts';
import { renderMetaMarker, type ReviewMeta } from './lib/markers.ts';
import { MESSAGES } from './lib/messages.ts';
import {
  isRenovatePr,
  MAJOR_LABEL,
  onlyRenovateCommits,
  type PullRequestCommit,
} from './lib/renovate.ts';
import type { LastReviewMeta, ReviewConfig, ThreadSummary } from './lib/types.ts';

export interface ReevaluationFacts {
  approve: boolean;
  ownerAuthored: boolean;
  lastReview: LastReviewMeta | null;
  fingerprint: string;
  threads: ThreadSummary[];
  changedLines: number;
  largeLabel: boolean;
}

export type Reevaluation = { approve: true } | { approve: false; reason: string };

type RecordedReview = LastReviewMeta & { unthreadedFindings: number; unread: string[] };

/** The last review if its result still holds for the current diff, or why it does not. */
function reusableReview(lastReview: LastReviewMeta | null, fingerprint: string): RecordedReview | string {
  if (!lastReview) return 'no earlier k8owl review';
  if (lastReview.diff !== fingerprint) return 'the diff changed since the last review';
  const { unthreadedFindings, unread } = lastReview;
  if (unthreadedFindings === null || unread === null) {
    return 'the last review did not record its findings and unread files';
  }
  return { ...lastReview, unthreadedFindings, unread };
}

export interface AutoMergeReevaluationFacts {
  approve: boolean;
  lastReview: LastReviewMeta | null;
  fingerprint: string;
  threads: ThreadSummary[];
  changedLines: number;
  majorLabel: boolean;
  onlyRenovateCommits: boolean;
}

export function reevaluateAutoMerge(
  facts: AutoMergeReevaluationFacts,
): { merge: true } | { merge: false; reason: string } {
  const lastReview = reusableReview(facts.lastReview, facts.fingerprint);
  if (typeof lastReview === 'string') return { merge: false, reason: lastReview };
  const { merge, holds } = decideAutoMerge({
    approve: facts.approve,
    renovatePr: true,
    blockingFindings: lastReview.unthreadedFindings,
    openBlockingThreads: countOpenBlockingThreads(facts.threads, []),
    openOtherThreads: countOpenOtherThreads(facts.threads),
    changedLines: facts.changedLines,
    unread: lastReview.unread.length,
    majorLabel: facts.majorLabel,
    updateRisks: lastReview.updateRisks,
    onlyRenovateCommits: facts.onlyRenovateCommits,
  });
  if (merge) return { merge: true };
  return {
    merge: false,
    reason: holds.length > 0 ? `held: ${holds.map((hold) => hold.kind).join(', ')}` : 'approve is off',
  };
}

export function reevaluateApproval(facts: ReevaluationFacts): Reevaluation {
  if (facts.lastReview?.state === 'APPROVED') return { approve: false, reason: 'already approved' };
  const lastReview = reusableReview(facts.lastReview, facts.fingerprint);
  if (typeof lastReview === 'string') return { approve: false, reason: lastReview };
  const { event, holds } = decideApproval({
    approve: facts.approve,
    ownerAuthored: facts.ownerAuthored,
    blockingFindings: lastReview.unthreadedFindings,
    openBlockingThreads: countOpenBlockingThreads(facts.threads, []),
    changedLines: facts.changedLines,
    largeLabel: facts.largeLabel,
    unread: lastReview.unread.length,
  });
  if (event === 'APPROVE') return { approve: true };
  return {
    approve: false,
    reason: holds.length > 0 ? `held: ${holds.map((hold) => hold.kind).join(', ')}` : 'not for k8owl to approve',
  };
}

interface PullRequest {
  user?: { login?: string };
  labels?: { name: string }[];
  base: { sha: string };
  head: { sha: string; ref: string };
}

export function runReevaluation({
  repo,
  prNumber,
  botName,
  config,
}: {
  repo: string;
  prNumber: string;
  botName: string;
  config: ReviewConfig;
}): void {
  const [owner, name] = repo.split('/') as [string, string];
  const pr = ghJson<PullRequest>(['api', `repos/${repo}/pulls/${prNumber}`]);
  const files = ghPaginate(`repos/${repo}/pulls/${prNumber}/files`);
  const lastReview = extractLastReviewMeta(fetchReviews(owner, name, Number(prNumber)), botName);
  const fingerprint = diffFingerprint(files);
  const { threads } = summarizeThreads(fetchThreads(owner, name, Number(prNumber)), botName);
  const changedLines = countChangedLines(files, config.ignore);
  const hasLabel = (name: string): boolean => (pr.labels ?? []).some((label) => label.name === name);

  if (isRenovatePr({ author: pr.user?.login, headRef: pr.head.ref, botName })) {
    const result = reevaluateAutoMerge({
      approve: config.approve,
      lastReview,
      fingerprint,
      threads,
      changedLines,
      majorLabel: hasLabel(MAJOR_LABEL),
      onlyRenovateCommits: onlyRenovateCommits(
        ghPaginate<PullRequestCommit>(`repos/${repo}/pulls/${prNumber}/commits`),
        pr.user?.login,
      ),
    });
    if (result.merge) setOutputs({ merge: 'true', head_sha: pr.head.sha });
    else notice(`Not merging on re-evaluation: ${result.reason}.`);
    return;
  }

  const result = reevaluateApproval({
    approve: config.approve,
    ownerAuthored: isOwnerAuthored(repo, pr.user?.login),
    lastReview,
    fingerprint,
    threads,
    changedLines,
    largeLabel: hasLabel(LARGE_LABEL),
  });
  if (!result.approve) {
    notice(`Not approving on re-evaluation: ${result.reason}.`);
    return;
  }

  // A push between the reads above and the POST would approve a commit
  // nobody reviewed; its own run reviews it instead.
  const latest = ghJson<PullRequest>(['api', `repos/${repo}/pulls/${prNumber}`]);
  if (latest.head.sha !== pr.head.sha) {
    notice('Not approving on re-evaluation: the PR head moved while checking.');
    return;
  }
  const meta: ReviewMeta = {
    sha: pr.head.sha,
    base: pr.base.sha,
    diff: fingerprint,
    instructions: config.instructions,
    model: config.model,
    ref: process.env.K8OWL_REF ?? '',
    run: process.env.RUN_URL ?? '',
    unthreadedFindings: 0,
    unread: [],
    updateRisks: null,
  };
  const review = ghJson(
    ['api', '--method', 'POST', `repos/${repo}/pulls/${prNumber}/reviews`, '--input', '-'],
    {
      input: JSON.stringify({
        commit_id: pr.head.sha,
        event: 'APPROVE',
        body: `${MESSAGES[config.language].reapproved}\n\n${renderMetaMarker(meta)}`,
      }),
    },
  );
  notice(`Approved on re-evaluation (review ${review.id}).`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runReevaluation({
    repo: requireEnv('REPO'),
    prNumber: requireEnv('PR_NUMBER'),
    botName: requireEnv('BOT_NAME'),
    config: JSON.parse(requireEnv('CONFIG')) as ReviewConfig,
  });
}
