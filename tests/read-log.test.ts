import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  countLines,
  filterUnread,
  loadExecutionLogs,
  mergeUnread,
  readCoverage,
  requiredReads,
  unreadFromLog,
} from '../scripts/lib/read-log.ts';
import type { ChangedFileEntry, ReviewContext } from '../scripts/lib/types.ts';

const read = (id: string, filePath: string) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: filePath } }] },
});
const result = (id: string, content: unknown, isError = false) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
});

const tempDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'k8owl-read-log-'));

test('loadExecutionLogs: 置き場にあるセッションのログを、ファイル名の順につなげる', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify([read('t1', '/d/a.ts.diff')]));
  fs.writeFileSync(path.join(dir, 'continuation.json'), JSON.stringify([read('t2', '/d/b.ts.diff')]));
  fs.writeFileSync(path.join(dir, 'broken.json'), '{');
  fs.writeFileSync(path.join(dir, 'object.json'), '{}');
  fs.writeFileSync(path.join(dir, 'notes.txt'), '[]');
  assert.deepEqual(loadExecutionLogs(dir), [read('t2', '/d/b.ts.diff'), read('t1', '/d/a.ts.diff')]);
});

test('loadExecutionLogs: 読めるログが 1 つもなければ null', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'review.json'), '{');
  assert.equal(loadExecutionLogs(dir), null);
  assert.equal(loadExecutionLogs(path.join(dir, 'missing')), null);
  assert.equal(loadExecutionLogs(undefined), null);
});

test('countLines: Read が付ける行番号の数を返し、末尾の改行のあとの空行は数えない', () => {
  const file = path.join(tempDir(), 'a.ts.diff');
  fs.writeFileSync(file, '@@ -1 +1 @@\n-old\n+new\n');
  assert.equal(countLines(file), 3);
  fs.writeFileSync(file, '@@ -1 +1 @@\n-old\n+new');
  assert.equal(countLines(file), 3);
  assert.equal(countLines(`${file}.missing`), 0);
});

test('filterUnread: diff にないパス・ignore に一致するパス・重複・壊れた要素を落とす', () => {
  const unread = filterUnread(
    [
      { path: 'src/a.ts', reason: ' 出力が途中で切れた ' },
      { path: 'src/a.ts', reason: '重複' },
      { path: 'src/elsewhere.ts', reason: 'diff にない' },
      { path: 'pnpm.lock', reason: 'lockfile' },
      { reason: 'path がない' },
      null,
      { path: 'src/nopatch.bin' },
    ],
    new Set(['src/a.ts', 'src/nopatch.bin', 'pnpm.lock']),
    ['*.lock'],
  );
  assert.deepEqual(unread, [
    { path: 'src/a.ts', reason: '出力が途中で切れた' },
    { path: 'src/nopatch.bin', reason: '' },
  ]);
});

test('filterUnread: 配列でなければ空', () => {
  assert.deepEqual(filterUnread(undefined, new Set(['src/a.ts']), []), []);
});

test('readCoverage: 成功した Read の結果に出た行番号を、ファイルごとに集める', () => {
  const coverage = readCoverage([
    read('t1', '/tmp/k8owl/diff/src/a.ts.diff'),
    result('t1', '     1\t@@ -1,2 +1,2 @@\n     2\t-old\n     3\t+new\n<system-reminder>note</system-reminder>'),
    read('t2', '/tmp/k8owl/diff/src/b.ts.diff'),
    result('t2', [{ type: 'text', text: '     1→@@ -1 +1 @@\n     2→+b' }]),
  ]);
  assert.deepEqual([...(coverage.get('/tmp/k8owl/diff/src/a.ts.diff') ?? [])], [1, 2, 3]);
  assert.deepEqual([...(coverage.get('/tmp/k8owl/diff/src/b.ts.diff') ?? [])], [1, 2]);
});

test('readCoverage: 失敗した Read や Read 以外のツールは数えない', () => {
  const coverage = readCoverage([
    read('t1', '/tmp/k8owl/diff/src/a.ts.diff'),
    result('t1', 'File content exceeds maximum allowed tokens', true),
    {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 't2', name: 'Grep', input: { path: '/tmp/k8owl/diff/src/b.ts.diff' } }],
      },
    },
    result('t2', '     1\t+b'),
  ]);
  assert.equal(coverage.size, 0);
});

const file = (filename: string, overrides: Partial<ChangedFileEntry> = {}): ChangedFileEntry => ({
  filename,
  status: 'modified',
  additions: 1,
  deletions: 1,
  hasPatch: true,
  ...overrides,
});

const context = (overrides: Partial<ReviewContext> = {}): ReviewContext =>
  ({
    diffDir: '/tmp/k8owl/diff',
    changedFiles: [file('src/a.ts'), file('src/b.ts'), file('pnpm-lock.yaml'), file('logo.png', { hasPatch: false })],
    lastReviewedSha: null,
    sameAsLastReview: false,
    changedSinceLastReview: null,
    previouslyUnread: [],
    ...overrides,
  }) as Partial<ReviewContext> as ReviewContext;

test('requiredReads: 初回のレビューでは、diff のあるファイルをすべて読む（ignore は除く）', () => {
  assert.deepEqual(requiredReads(context(), ['pnpm-lock.yaml']), [
    { path: 'src/a.ts', diffs: ['/tmp/k8owl/diff/src/a.ts.diff'] },
    { path: 'src/b.ts', diffs: ['/tmp/k8owl/diff/src/b.ts.diff'] },
  ]);
});

test('requiredReads: commit が同じ再レビューでは、前回の読み残しだけを読む', () => {
  const required = requiredReads(
    context({ lastReviewedSha: 'aaaaaaa', sameAsLastReview: true, previouslyUnread: ['src/b.ts'] }),
    [],
  );
  assert.deepEqual(required, [{ path: 'src/b.ts', diffs: ['/tmp/k8owl/diff/src/b.ts.diff'] }]);
});

test('requiredReads: 前回からの差分を読む再レビューでは、変わったファイルと、抜けたファイルと、前回の読み残しを読む', () => {
  const required = requiredReads(
    context({
      lastReviewedSha: 'aaaaaaa',
      changedSinceLastReview: {
        deltaDir: '/tmp/k8owl/delta',
        changed: [{ filename: 'src/a.ts', hasPatch: true }],
        left: [
          { filename: 'tests/a.test.ts', hasPatch: true },
          { filename: 'gone.png', hasPatch: false },
        ],
        leftPatch: 'interdiff',
      },
      previouslyUnread: ['src/b.ts'],
    }),
    [],
  );
  assert.deepEqual(required, [
    { path: 'src/a.ts', diffs: ['/tmp/k8owl/delta/src/a.ts.diff', '/tmp/k8owl/diff/src/a.ts.diff'] },
    { path: 'src/b.ts', diffs: ['/tmp/k8owl/diff/src/b.ts.diff'] },
    { path: 'tests/a.test.ts', diffs: ['/tmp/k8owl/delta/tests/a.test.ts.diff'] },
  ]);
});

test('requiredReads: PR の diff がなく interdiff だけがあるファイルも、読む必要がある', () => {
  const required = requiredReads(
    context({
      lastReviewedSha: 'aaaaaaa',
      changedSinceLastReview: {
        deltaDir: '/tmp/k8owl/delta',
        changed: [{ filename: 'logo.png', hasPatch: true }],
        left: [],
        leftPatch: 'interdiff',
      },
    }),
    [],
  );
  assert.deepEqual(required, [{ path: 'logo.png', diffs: ['/tmp/k8owl/delta/logo.png.diff'] }]);
});

test('requiredReads: PR 全体を読み直す再レビューでは、すべてのファイルを PR の diff で読み、抜けたファイルも読む', () => {
  const required = requiredReads(
    context({
      lastReviewedSha: 'aaaaaaa',
      changedSinceLastReview: {
        deltaDir: '/tmp/k8owl/delta',
        changed: null,
        left: [{ filename: 'tests/a.test.ts', hasPatch: true }],
        leftPatch: 'reviewed',
      },
      previouslyUnread: ['src/b.ts'],
    }),
    ['pnpm-lock.yaml'],
  );
  assert.deepEqual(required, [
    { path: 'src/a.ts', diffs: ['/tmp/k8owl/diff/src/a.ts.diff'] },
    { path: 'src/b.ts', diffs: ['/tmp/k8owl/diff/src/b.ts.diff'] },
    { path: 'tests/a.test.ts', diffs: ['/tmp/k8owl/delta/tests/a.test.ts.diff'] },
  ]);
});

const lines = (counts: Record<string, number>) => (filePath: string) => counts[filePath] ?? 0;

test('unreadFromLog: 開いていない diff と途中までしか読んでいない diff を読み残しにする', () => {
  const unread = unreadFromLog({
    required: [
      { path: 'src/a.ts', diffs: ['/d/src/a.ts.diff'] },
      { path: 'src/b.ts', diffs: ['/d/src/b.ts.diff'] },
      { path: 'src/c.ts', diffs: ['/d/src/c.ts.diff'] },
    ],
    coverage: new Map([
      ['/d/src/b.ts.diff', new Set([1, 2])],
      ['/d/src/c.ts.diff', new Set([1, 2, 3])],
    ]),
    countLines: lines({ '/d/src/a.ts.diff': 3, '/d/src/b.ts.diff': 5, '/d/src/c.ts.diff': 3 }),
    language: 'ja',
  });
  assert.deepEqual(unread, [
    { path: 'src/a.ts', reason: 'diff を開いていない' },
    { path: 'src/b.ts', reason: 'diff を 5 行中 2 行しか読んでいない' },
  ]);
});

test('unreadFromLog: 行数が足りていても、先頭から最後の行まで見ていなければ読み残しにする', () => {
  // Read はファイル末尾の改行のあとにも空の行番号を 1 つ出す
  const unread = unreadFromLog({
    required: [{ path: 'src/a.ts', diffs: ['/d/src/a.ts.diff'] }],
    coverage: new Map([['/d/src/a.ts.diff', new Set([2, 3, 4])]]),
    countLines: lines({ '/d/src/a.ts.diff': 3 }),
    language: 'ja',
  });
  assert.deepEqual(unread, [{ path: 'src/a.ts', reason: 'diff を 3 行中 2 行しか読んでいない' }]);
});

test('unreadFromLog: interdiff と PR の diff は、どちらかを最後まで読めば読んだことにする', () => {
  const unreadAfter = (coverage: Map<string, Set<number>>) =>
    unreadFromLog({
      required: [{ path: 'src/a.ts', diffs: ['/delta/src/a.ts.diff', '/d/src/a.ts.diff'] }],
      coverage,
      countLines: lines({ '/delta/src/a.ts.diff': 2, '/d/src/a.ts.diff': 3 }),
      language: 'ja',
    });
  assert.deepEqual(unreadAfter(new Map([['/delta/src/a.ts.diff', new Set([1, 2])]])), []);
  assert.deepEqual(unreadAfter(new Map([['/d/src/a.ts.diff', new Set([1, 2, 3])]])), []);
  assert.deepEqual(unreadAfter(new Map([['/delta/src/a.ts.diff', new Set([1])]])), [
    { path: 'src/a.ts', reason: 'diff を 2 行中 1 行しか読んでいない' },
  ]);
});

test('unreadFromLog: 実行ログがなければ、読むべきファイルをすべて読み残しにする', () => {
  const unread = unreadFromLog({
    required: [{ path: 'src/a.ts', diffs: ['/d/src/a.ts.diff'] }],
    coverage: null,
    countLines: lines({ '/d/src/a.ts.diff': 3 }),
    language: 'en',
  });
  assert.deepEqual(unread, [{ path: 'src/a.ts', reason: 'No execution log to confirm the diff was read.' }]);
});

test('mergeUnread: Claude の申告を先に並べ、同じファイルは申告の理由を残す', () => {
  assert.deepEqual(
    mergeUnread(
      [{ path: 'src/b.ts', reason: '出力が途中で切れた' }],
      [
        { path: 'src/a.ts', reason: 'diff を開いていない' },
        { path: 'src/b.ts', reason: 'diff を 5 行中 2 行しか読んでいない' },
      ],
    ),
    [
      { path: 'src/b.ts', reason: '出力が途中で切れた' },
      { path: 'src/a.ts', reason: 'diff を開いていない' },
    ],
  );
});
