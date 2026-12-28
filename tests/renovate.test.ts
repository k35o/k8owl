import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isRenovatePr,
  onlyRenovateCommits,
  parseUpdateRisks,
  type PullRequestCommit,
} from '../scripts/lib/renovate.ts';

const BOT = 'k8o-bot[bot]';

test('isRenovatePr: Renovate アプリの PR と、自 bot と同じ App の Renovate が出した PR を見分ける', () => {
  assert.ok(isRenovatePr({ author: 'renovate[bot]', headRef: 'renovate/all-minor-patch', botName: BOT }));
  assert.ok(isRenovatePr({ author: 'k8o-bot', headRef: 'renovate/vercel-69.x', botName: BOT }));
});

test('isRenovatePr: 同じ App のリリース PR と、人が renovate/ ブランチから出した PR は含めない', () => {
  assert.ok(!isRenovatePr({ author: BOT, headRef: 'pnpm-release/main', botName: BOT }));
  assert.ok(!isRenovatePr({ author: 'k35o', headRef: 'renovate/vercel-69.x', botName: BOT }));
  assert.ok(!isRenovatePr({ author: undefined, headRef: 'renovate/vercel-69.x', botName: BOT }));
});

const commit = (author: string, committer: string, verified: boolean): PullRequestCommit => ({
  author: { login: author },
  committer: { login: committer },
  commit: { verification: { verified } },
});

test('onlyRenovateCommits: GitHub が署名した Renovate のコミットだけなら true', () => {
  assert.ok(onlyRenovateCommits([commit('renovate[bot]', 'web-flow', true)], 'renovate[bot]'));
});

test('onlyRenovateCommits: ほかの人のコミットや、作者を Renovate に見せかけたコミットがあれば false', () => {
  const own = commit('renovate[bot]', 'web-flow', true);
  assert.ok(!onlyRenovateCommits([own, commit('k35o', 'web-flow', true)], 'renovate[bot]'));
  assert.ok(!onlyRenovateCommits([own, commit('renovate[bot]', 'k35o', true)], 'renovate[bot]'));
  assert.ok(!onlyRenovateCommits([own, commit('renovate[bot]', 'web-flow', false)], 'renovate[bot]'));
  assert.ok(!onlyRenovateCommits([], 'renovate[bot]'));
});

test('parseUpdateRisks: 空の配列は「リスクなし」、省略や壊れた値は「確かめられなかった」として区別する', () => {
  assert.deepEqual(parseUpdateRisks([]), []);
  assert.deepEqual(parseUpdateRisks([{ kind: 'breaking', dependency: 'delta', reason: '既定値が変わる' }]), [
    { kind: 'breaking', dependency: 'delta', reason: '既定値が変わる' },
  ]);
  assert.equal(parseUpdateRisks(undefined), null);
  assert.equal(parseUpdateRisks([{ kind: 'minor', dependency: 'delta', reason: '' }]), null);
});
