import { normalizeLogin, sameLogin } from './bot.ts';
import type { UpdateRisk } from './types.ts';

/** Renovate puts this label on a PR that holds a major update (see the README). */
export const MAJOR_LABEL = 'renovate:major';

/**
 * A self-hosted Renovate can share k8owl's App, and that App also opens release
 * PRs, so for the App's own PRs the branch tells the two apart.
 */
export function isRenovatePr(pr: { author: string | undefined; headRef: string; botName: string }): boolean {
  if (!pr.author) return false;
  if (normalizeLogin(pr.author) === 'renovate') return true;
  return sameLogin(pr.author, pr.botName) && pr.headRef.startsWith('renovate/');
}

export interface PullRequestCommit {
  author?: { login?: string } | null;
  committer?: { login?: string } | null;
  commit: { verification?: { verified?: boolean } | null };
}

/**
 * Whether every commit is Renovate's own. The author alone is not enough: it
 * comes from the commit's email, which anyone who can push can set. Renovate
 * commits through the API, which GitHub signs as `web-flow`.
 */
export function onlyRenovateCommits(commits: PullRequestCommit[], prAuthor: string | undefined): boolean {
  return (
    commits.length > 0 &&
    commits.every(
      (commit) =>
        sameLogin(commit.author?.login, prAuthor) &&
        commit.committer?.login === 'web-flow' &&
        commit.commit.verification?.verified === true,
    )
  );
}

/** null when the review did not answer, which must not pass for "no risks". */
export function parseUpdateRisks(raw: unknown): UpdateRisk[] | null {
  if (!Array.isArray(raw)) return null;
  const risks: UpdateRisk[] = [];
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return null;
    const { kind, dependency, reason } = entry as Record<string, unknown>;
    if (kind !== 'breaking' && kind !== 'large') return null;
    if (typeof dependency !== 'string' || typeof reason !== 'string') return null;
    risks.push({ kind, dependency, reason });
  }
  return risks;
}
