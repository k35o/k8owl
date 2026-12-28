import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isRenovatePr,
  onlyMovesOwnPin,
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

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const pin = (sign: string, sha: string, workflow = 'k35o/k8owl/.github/workflows/review.yml', comment = ' # main'): string =>
  `${sign}    uses: ${workflow}@${sha}${comment}`;
const OWN_PIN = ['@@ -14,3 +14,3 @@ jobs:', '   k8owl:', pin('-', SHA_A), pin('+', SHA_B), '     permissions:'].join('\n');

test('onlyMovesOwnPin: k8owl の workflow の commit SHA だけが変わる PR なら true', () => {
  assert.ok(onlyMovesOwnPin([OWN_PIN], 'k35o/dotfiles', 'k35o/k8owl'));
});

test('onlyMovesOwnPin: ほかの行やファイルも変える PR は false', () => {
  assert.ok(!onlyMovesOwnPin([`${OWN_PIN}\n+      contents: write`], 'k35o/dotfiles', 'k35o/k8owl'));
  assert.ok(!onlyMovesOwnPin([`${OWN_PIN}\n-      contents: read\n+      contents: write`], 'k35o/dotfiles', 'k35o/k8owl'));
  assert.ok(!onlyMovesOwnPin([OWN_PIN, '+{}'], 'k35o/dotfiles', 'k35o/k8owl'));
  assert.ok(!onlyMovesOwnPin([OWN_PIN, undefined], 'k35o/dotfiles', 'k35o/k8owl'));
  assert.ok(!onlyMovesOwnPin([], 'k35o/dotfiles', 'k35o/k8owl'));
});

test('onlyMovesOwnPin: 参照先のリポジトリや workflow が変わる PR は false', () => {
  const other = [pin('-', SHA_A), pin('+', SHA_B, 'evil/k8owl/.github/workflows/review.yml')].join('\n');
  const renamed = [pin('-', SHA_A), pin('+', SHA_B, 'k35o/k8owl/.github/workflows/other.yml')].join('\n');
  const branch = [pin('-', SHA_A), pin('+', 'main')].join('\n');

  assert.ok(!onlyMovesOwnPin([other], 'k35o/dotfiles', 'k35o/k8owl'));
  assert.ok(!onlyMovesOwnPin([renamed], 'k35o/dotfiles', 'k35o/k8owl'));
  assert.ok(!onlyMovesOwnPin([branch], 'k35o/dotfiles', 'k35o/k8owl'));
});

test('onlyMovesOwnPin: k8owl の持ち主と違う人のリポジトリでは false', () => {
  assert.ok(!onlyMovesOwnPin([OWN_PIN], 'someone/app', 'k35o/k8owl'));
});

test('parseUpdateRisks: 空の配列は「リスクなし」、省略や壊れた値は「確かめられなかった」として区別する', () => {
  assert.deepEqual(parseUpdateRisks([]), []);
  assert.deepEqual(parseUpdateRisks([{ kind: 'breaking', dependency: 'delta', reason: '既定値が変わる' }]), [
    { kind: 'breaking', dependency: 'delta', reason: '既定値が変わる' },
  ]);
  assert.equal(parseUpdateRisks(undefined), null);
  assert.equal(parseUpdateRisks([{ kind: 'minor', dependency: 'delta', reason: '' }]), null);
});
