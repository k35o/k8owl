import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeContinuation, parseContinuation } from '../scripts/lib/continuation.ts';

const finding = (path: string, line: number, body: string, overrides: Record<string, unknown> = {}) => ({
  path,
  line,
  severity: 'warning',
  confidence: 90,
  body,
  ...overrides,
});

const first = {
  summary: '`src/b.ts` は読めていません。',
  comments: [finding('src/a.ts', 10, 'a の指摘')],
  unread: [{ path: 'src/b.ts', reason: '時間切れ' }],
  resolved_comment_ids: [101],
  resolution_checks: [{ root_id: 202, accept: true, reason: '直っている' }],
};

test('mergeContinuation: 続きの summary と unread で置き換え、指摘は 1 回目に足す', () => {
  const merged = mergeContinuation(first, {
    summary: '`src/b.ts` も読み、問題は 1 件です。',
    comments: [finding('src/b.ts', 3, 'b の指摘')],
    unread: [],
    resolved_comment_ids: [],
    resolution_checks: [],
  });
  assert.deepEqual(merged, {
    summary: '`src/b.ts` も読み、問題は 1 件です。',
    comments: [finding('src/a.ts', 10, 'a の指摘'), finding('src/b.ts', 3, 'b の指摘')],
    unread: [],
    resolved_comment_ids: [101],
    resolution_checks: [{ root_id: 202, accept: true, reason: '直っている' }],
  });
});

test('mergeContinuation: 更新のリスクは両方のものを足し、片方でも書いていなければ確かめていないものとして落とす', () => {
  const risk = (dependency: string) => ({ kind: 'breaking', dependency, reason: '既定値が変わる' });
  const continuation = { summary: 'まとめ', comments: [], unread: [] };
  assert.deepEqual(
    mergeContinuation(
      { ...first, update_risks: [risk('delta')] },
      { ...continuation, update_risks: [risk('delta'), risk('vite')] },
    ).update_risks,
    [risk('delta'), risk('vite')],
  );
  assert.equal(mergeContinuation({ ...first, update_risks: [] }, continuation).update_risks, undefined);
  assert.equal(mergeContinuation(first, { ...continuation, update_risks: [] }).update_risks, undefined);
});

test('mergeContinuation: 1 回目が指摘した行への続きの指摘は落とす', () => {
  const merged = mergeContinuation(first, {
    summary: 'まとめ',
    comments: [
      finding('src/a.ts', 10, '同じ行への別の書き方', { side: 'RIGHT' }),
      finding('src/a.ts', 10, '削除行側への指摘', { side: 'LEFT' }),
    ],
    unread: [],
  });
  assert.deepEqual(merged.comments, [
    finding('src/a.ts', 10, 'a の指摘'),
    finding('src/a.ts', 10, '削除行側への指摘', { side: 'LEFT' }),
  ]);
});

test('mergeContinuation: 続きがない、または summary が空なら 1 回目をそのまま使う', () => {
  assert.equal(mergeContinuation(first, null), first);
  assert.equal(mergeContinuation(first, { summary: ' ', comments: [], unread: [] }), first);
});

test('parseContinuation: 続きが走らなかったときと壊れた出力は null', () => {
  assert.equal(parseContinuation(undefined), null);
  assert.equal(parseContinuation(''), null);
  assert.equal(parseContinuation('{'), null);
});

test('parseContinuation: 構造化出力を読み、文字どおりの \\n を改行に直す', () => {
  assert.deepEqual(parseContinuation(JSON.stringify({ summary: '1 行目\\n2 行目', comments: [], unread: [] })), {
    summary: '1 行目\n2 行目',
    comments: [],
    unread: [],
  });
});
