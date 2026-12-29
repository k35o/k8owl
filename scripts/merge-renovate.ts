// Merge a Renovate PR that the review cleared, once its checks pass.
//
// Runs in its own job, away from the model: the token here can write to the
// repository. GitHub's auto-merge cannot do this, because it waits for the
// approvals that the App bypasses.
//
// Required env: REPO, PR_NUMBER, HEAD_SHA, SKIP_LABEL

import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { addStepSummary, notice } from './lib/actions.ts';
import { requireEnv } from './lib/env.ts';
import { failureDetail, gh, ghJson, ghPaginate } from './lib/gh.ts';
import { MAJOR_LABEL } from './lib/renovate.ts';

const DEADLINE_MS = 20 * 60 * 1000;
const POLL_MS = 20 * 1000;
const MERGE_ATTEMPTS = 3;
// The jobs of review.yml. A reusable workflow's checks are named
// `<caller job> / <job>`, and waiting for them would be waiting for itself.
const OWN_CHECK = / \/ k8owl(-merge)?$/;
const PASSING = new Set(['success', 'neutral', 'skipped']);

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface CommitStatus {
  context: string;
  state: string;
}

export type ChecksState = { kind: 'pending' } | { kind: 'passed' } | { kind: 'failed'; names: string[] };

/** A commit without any check stays pending: nothing has vouched for it. */
export function summarizeChecks(runs: CheckRun[], statuses: CommitStatus[]): ChecksState {
  const others = runs.filter((run) => !OWN_CHECK.test(run.name));
  const failed = [
    ...others
      .filter((run) => run.status === 'completed' && !PASSING.has(run.conclusion ?? ''))
      .map((run) => run.name),
    ...statuses
      .filter((status) => status.state !== 'success' && status.state !== 'pending')
      .map((status) => status.context),
  ];
  if (failed.length > 0) return { kind: 'failed', names: failed };
  const pending =
    others.length === 0 ||
    others.some((run) => run.status !== 'completed') ||
    statuses.some((status) => status.state === 'pending');
  return pending ? { kind: 'pending' } : { kind: 'passed' };
}

export interface MergeTarget {
  state: string;
  draft?: boolean;
  mergeable?: boolean | null;
  head: { sha: string };
  base: { ref: string };
  labels?: { name: string }[];
}

/** Why the PR must not be merged any more, whatever its checks say. */
export function stopReason(
  pr: MergeTarget,
  reviews: { state: string }[],
  expected: { headSha: string; skipLabel: string; behindBy: number },
): string | null {
  if (pr.state !== 'open') return 'the PR is closed';
  if (pr.draft) return 'the PR is a draft';
  if (pr.head.sha !== expected.headSha) return 'the PR head moved; its own run reviews the new commit';
  if (pr.mergeable === false) return 'the PR has conflicts';
  // Git can combine two lockfiles into a broken one without a conflict.
  if (expected.behindBy > 0) {
    return `the PR is behind ${pr.base.ref}, so its checks ran without the latest commits`;
  }
  for (const label of [MAJOR_LABEL, expected.skipLabel]) {
    if ((pr.labels ?? []).some((entry) => entry.name === label)) return `the PR has the ${label} label`;
  }
  if (reviews.some((review) => review.state === 'CHANGES_REQUESTED')) return 'changes were requested';
  return null;
}

function fetchCheckRuns(repo: string, sha: string): CheckRun[] {
  const runs: CheckRun[] = [];
  for (let page = 1; ; page += 1) {
    const chunk = ghJson<{ total_count: number; check_runs: CheckRun[] }>([
      'api',
      `repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`,
    ]);
    runs.push(...chunk.check_runs);
    if (chunk.check_runs.length === 0 || runs.length >= chunk.total_count) return runs;
  }
}

function report(message: string): void {
  notice(message);
  addStepSummary(`### k8owl merge\n\n${message}\n`);
}

async function main(): Promise<void> {
  const repo = requireEnv('REPO');
  const prNumber = requireEnv('PR_NUMBER');
  const headSha = requireEnv('HEAD_SHA');
  const skipLabel = requireEnv('SKIP_LABEL');
  const deadline = Date.now() + DEADLINE_MS;
  let attempts = 0;

  while (Date.now() < deadline) {
    const pr = ghJson<MergeTarget>(['api', `repos/${repo}/pulls/${prNumber}`]);
    const reviews = ghPaginate<{ state: string }>(`repos/${repo}/pulls/${prNumber}/reviews`);
    const { behind_by: behindBy } = ghJson<{ behind_by: number }>([
      'api',
      `repos/${repo}/compare/${encodeURIComponent(pr.base.ref)}...${headSha}`,
      '--jq',
      '{behind_by}',
    ]);
    const stop = stopReason(pr, reviews, { headSha, skipLabel, behindBy });
    if (stop) return report(`Not merging: ${stop}.`);

    const { statuses } = ghJson<{ statuses: CommitStatus[] }>([
      'api',
      `repos/${repo}/commits/${headSha}/status?per_page=100`,
    ]);
    const checks = summarizeChecks(fetchCheckRuns(repo, headSha), statuses);
    if (checks.kind === 'failed') return report(`Not merging: failed checks (${checks.names.join(', ')}).`);
    if (checks.kind === 'passed') {
      const result = gh(
        [
          'api',
          '--method',
          'PUT',
          `repos/${repo}/pulls/${prNumber}/merge`,
          '-f',
          'merge_method=merge',
          '-f',
          `sha=${headSha}`,
        ],
        { allowFailure: true },
      );
      if (result.ok) return report(`Merged #${prNumber} at ${headSha}.`);
      // A required check that has not been reported yet also ends up here.
      attempts += 1;
      if (attempts === MERGE_ATTEMPTS) {
        throw new Error(
          `GitHub refused to merge #${prNumber}. Check that the App can bypass the pull request rule: ${failureDetail(result)}`,
        );
      }
    }
    await sleep(POLL_MS);
  }
  report('Not merging: the checks did not finish in time.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
