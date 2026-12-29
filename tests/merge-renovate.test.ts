import assert from 'node:assert/strict';
import test from 'node:test';

import { type CheckRun, type MergeTarget, stopReason, summarizeChecks } from '../scripts/merge-renovate.ts';

const run = (name: string, conclusion: string | null): CheckRun => ({
  name,
  status: conclusion === null ? 'in_progress' : 'completed',
  conclusion,
});

test('summarizeChecks: skipped と neutral も含めてすべて通っていれば passed', () => {
  assert.deepEqual(
    summarizeChecks(
      [run('ci', 'success'), run('deploy', 'skipped'), run('CodeQL', 'neutral')],
      [{ context: 'renovate/stability-days', state: 'success' }],
    ),
    { kind: 'passed' },
  );
});

test('summarizeChecks: 1 つでも失敗かキャンセルがあれば、ほかを待たずに failed', () => {
  assert.deepEqual(summarizeChecks([run('ci', 'failure'), run('vrt', null)], []), {
    kind: 'failed',
    names: ['ci'],
  });
  assert.deepEqual(summarizeChecks([run('ci', 'cancelled')], [{ context: 'legacy', state: 'error' }]), {
    kind: 'failed',
    names: ['ci', 'legacy'],
  });
});

test('summarizeChecks: 終わっていないチェックがあるか、チェックが 1 つもなければ pending', () => {
  assert.deepEqual(summarizeChecks([run('ci', 'success'), run('vrt', null)], []), { kind: 'pending' });
  assert.deepEqual(
    summarizeChecks([run('ci', 'success')], [{ context: 'renovate/stability-days', state: 'pending' }]),
    { kind: 'pending' },
  );
  assert.deepEqual(summarizeChecks([], []), { kind: 'pending' });
});

test('summarizeChecks: k8owl 自身のジョブは数えない', () => {
  assert.deepEqual(
    summarizeChecks([run('ci', 'success'), run('k8owl / k8owl', 'success'), run('k8owl / k8owl-merge', null)], []),
    { kind: 'passed' },
  );
  assert.deepEqual(summarizeChecks([run('k8owl / k8owl', 'success')], []), { kind: 'pending' });
});

const EXPECTED = { headSha: 'aaaaaaa', skipLabel: 'k8owl:skip', behindBy: 0 };
const pr = (overrides: Partial<MergeTarget> = {}): MergeTarget => ({
  state: 'open',
  draft: false,
  mergeable: true,
  head: { sha: 'aaaaaaa' },
  base: { ref: 'main' },
  labels: [{ name: 'renovate' }],
  ...overrides,
});

test('stopReason: レビューした commit のまま開いている PR は止めない', () => {
  assert.equal(stopReason(pr(), [{ state: 'COMMENTED' }], EXPECTED), null);
  assert.equal(stopReason(pr({ mergeable: null }), [], EXPECTED), null);
});

test('stopReason: 待つ間に状況が変わった PR は止める', () => {
  for (const changed of [
    pr({ state: 'closed' }),
    pr({ draft: true }),
    pr({ mergeable: false }),
    pr({ head: { sha: 'bbbbbbb' } }),
    pr({ labels: [{ name: 'renovate:major' }] }),
    pr({ labels: [{ name: 'k8owl:skip' }] }),
  ]) {
    assert.notEqual(stopReason(changed, [], EXPECTED), null, JSON.stringify(changed));
  }
  assert.notEqual(stopReason(pr(), [{ state: 'CHANGES_REQUESTED' }], EXPECTED), null);
});

test('stopReason: base の最新のコミットを含まない PR は、衝突がなくても止める', () => {
  assert.equal(
    stopReason(pr({ mergeable: true }), [], { ...EXPECTED, behindBy: 1 }),
    'the PR is behind main, so its checks ran without the latest commits',
  );
});
