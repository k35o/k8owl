import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sameLogin } from '../scripts/lib/bot.ts';
import {
  diffFingerprint,
  extractLastReviewMeta,
  filesTouchedSince,
  findDigestUpdates,
  reviewBaseline,
  summarizeChangedSince,
  summarizeCompare,
  summarizeThreads,
} from '../scripts/collect-context.ts';

// GraphQL は Bot の login を `[bot]` サフィックスなしで返す（REST は付き）。
// フィクスチャは実 API に合わせてサフィックスなしにしてある。
const BOT_NAME = 'k35o-bot[bot]';

test('sameLogin は GraphQL / REST の表記差を吸収する', () => {
  assert.ok(sameLogin('k35o-bot', 'k35o-bot[bot]'));
  assert.ok(sameLogin('k35o-bot[bot]', 'k35o-bot[bot]'));
  assert.ok(sameLogin('k35o-bot', 'k35o-bot'));
  assert.ok(!sameLogin('renovate', 'k35o-bot[bot]'));
  assert.ok(!sameLogin(null, 'k35o-bot[bot]'));
});

test('extractLastReviewMeta: サフィックスなし login の bot レビューからマーカーを拾う', () => {
  const reviews = [
    { author: { login: 'k35o-bot' }, state: 'COMMENTED', body: 'old <!-- k8owl:meta {"sha":"aaaaaaa"} -->' },
    { author: { login: 'k8o' }, state: 'COMMENTED', body: 'human <!-- k8owl:meta {"sha":"1234abc"} -->' },
    {
      author: { login: 'k35o-bot' },
      state: 'DISMISSED',
      body: 'new <!-- k8owl:meta {"sha":"bbbbbbb","base":"ccccccc","diff":"f00d","unthreadedFindings":1,"unread":["src/a.ts"],"updateRisks":2} -->',
    },
  ];
  assert.deepEqual(extractLastReviewMeta(reviews, BOT_NAME), {
    sha: 'bbbbbbb',
    base: 'ccccccc',
    diff: 'f00d',
    state: 'DISMISSED',
    unthreadedFindings: 1,
    unread: ['src/a.ts'],
    updateRisks: 2,
  });
  assert.equal(extractLastReviewMeta([], BOT_NAME), null);
  assert.equal(
    extractLastReviewMeta([{ author: { login: 'k35o-bot' }, body: 'no marker' }], BOT_NAME),
    null,
  );
});

test('extractLastReviewMeta: 記録していない項目や形の違う値は null にする', () => {
  const reviews = [
    {
      author: { login: 'k35o-bot' },
      state: 'COMMENTED',
      body: '<!-- k8owl:meta {"sha":"aaaaaaa","base":"../../evil","unthreadedFindings":"0","unread":-1} -->',
    },
  ];
  assert.deepEqual(extractLastReviewMeta(reviews, BOT_NAME), {
    sha: 'aaaaaaa',
    base: null,
    diff: null,
    state: 'COMMENTED',
    unthreadedFindings: null,
    unread: null,
    updateRisks: null,
  });
});

test('extractLastReviewMeta: 読み残しを件数だけで記録したマーカーは、どのファイルか分からないので null にする', () => {
  const reviews = [
    {
      author: { login: 'k35o-bot' },
      state: 'COMMENTED',
      body: '<!-- k8owl:meta {"sha":"aaaaaaa","unthreadedFindings":0,"unread":6} -->',
    },
  ];
  assert.equal(extractLastReviewMeta(reviews, BOT_NAME)?.unread, null);
});

const lastMeta = {
  sha: 'aaaaaaa',
  base: 'ccccccc',
  diff: 'f00d',
  state: 'COMMENTED',
  unthreadedFindings: 0,
  unread: ['src/types.ts', 'src/removed.ts'],
  updateRisks: null,
};

const now = {
  sha: 'aaaaaaa',
  diff: 'f00d',
  files: [
    { filename: 'src/types.ts', status: 'modified' },
    { filename: 'src/a.ts', status: 'modified' },
  ],
  since: null,
};

test('reviewBaseline: 前回の読み残しのうち、今の diff にあるファイルだけを引き継ぐ', () => {
  assert.deepEqual(reviewBaseline(lastMeta, now), {
    lastReviewedSha: 'aaaaaaa',
    sameAsLastReview: true,
    previouslyUnread: ['src/types.ts'],
  });
  assert.equal(reviewBaseline(lastMeta, { ...now, sha: 'bbbbbbb' }).sameAsLastReview, false);
});

test('reviewBaseline: 前回の読み残しは、rename されていれば新しい名前で引き継ぐ', () => {
  const renamed = { filename: 'src/kinds.ts', status: 'renamed', previous_filename: 'src/types.ts' };
  const since = { status: 'ahead', merge_base_commit: { sha: 'aaaaaaa' }, files: [renamed] };
  const { previouslyUnread } = reviewBaseline(lastMeta, { ...now, sha: 'bbbbbbb', files: [renamed], since });
  assert.deepEqual(previouslyUnread, ['src/kinds.ts']);
});

test('reviewBaseline: commit が同じでも、base の付け替えで PR の差分が変わっていれば、前回と同じとはみなさない', () => {
  assert.equal(reviewBaseline(lastMeta, { ...now, diff: 'beef' }).sameAsLastReview, false);
});

test('reviewBaseline: 何を読み残したか記録していないレビューは、差分レビューの起点にしない', () => {
  const full = { lastReviewedSha: null, sameAsLastReview: false, previouslyUnread: [] };
  assert.deepEqual(reviewBaseline({ ...lastMeta, unread: null }, now), full);
  assert.deepEqual(reviewBaseline(null, now), full);
});

test('extractLastReviewMeta: commit 形式でない sha のマーカーは無視して古い正当なマーカーに戻る', () => {
  // レビュー本文は後から編集できるため、compare API のパスに流れる sha は形式検証する
  const reviews = [
    { author: { login: 'k35o-bot' }, body: '<!-- k8owl:meta {"sha":"aaaaaaa"} -->' },
    { author: { login: 'k35o-bot' }, body: '<!-- k8owl:meta {"sha":"../../evil"} -->' },
  ];
  assert.equal(extractLastReviewMeta(reviews, BOT_NAME)?.sha, 'aaaaaaa');
});

const FILE = {
  filename: 'src/a.ts',
  status: 'modified',
  patch: '@@ -10,3 +10,4 @@ export function a() {\n const x = 1;\n+const y = 2;\n return x;',
};

test('diffFingerprint: base の変更で hunk の行番号だけがずれても同じ値になる', () => {
  const rebased = { ...FILE, patch: FILE.patch.replace('@@ -10,3 +10,4 @@', '@@ -42,3 +42,4 @@') };
  assert.equal(diffFingerprint([FILE]), diffFingerprint([rebased]));
});

test('diffFingerprint: ファイルの並び順に左右されない', () => {
  const other = { filename: 'src/b.ts', status: 'added', patch: '@@ -0,0 +1 @@\n+export {};' };
  assert.equal(diffFingerprint([FILE, other]), diffFingerprint([other, FILE]));
});

test('diffFingerprint: 追加行の中身が変われば値も変わる', () => {
  const edited = { ...FILE, patch: FILE.patch.replace('const y = 2;', 'const y = 3;') };
  assert.notEqual(diffFingerprint([FILE]), diffFingerprint([edited]));
});

test('diffFingerprint: patch のないファイルは blob の SHA で見分ける', () => {
  const binary = { filename: 'logo.png', status: 'modified', sha: 'aaa' };
  assert.notEqual(diffFingerprint([binary]), diffFingerprint([{ ...binary, sha: 'bbb' }]));
});

test('summarizeThreads: byK8owl / isBot がサフィックスなし login でも立ち、切り詰めを記録する', () => {
  const threads = [
    {
      isResolved: false,
      isOutdated: false,
      path: 'src/a.ts',
      line: 3,
      originalLine: 3,
      comments: {
        totalCount: 12,
        nodes: [
          { databaseId: 101, author: { login: 'k35o-bot' }, body: '指摘' },
          { databaseId: 102, author: { login: 'k8o' }, body: '返信' },
        ],
      },
    },
    {
      isResolved: true,
      isOutdated: true,
      path: 'src/b.ts',
      line: null,
      originalLine: 9,
      comments: {
        totalCount: 1,
        nodes: [{ databaseId: 201, author: { login: 'k35o-bot' }, body: '解決済み' }],
      },
    },
  ];
  const { threads: shaped, dropped } = summarizeThreads(threads, BOT_NAME);
  assert.equal(dropped, 0);
  assert.equal(shaped[0]!.byK8owl, true);
  assert.equal(shaped[0]!.rootId, 101);
  assert.equal(shaped[0]!.repliesTruncated, true);
  assert.equal(shaped[0]!.comments[0]!.isBot, true);
  assert.equal(shaped[0]!.comments[1]!.isBot, false);
  // 解決済みスレッドは 1 コメントの要約に圧縮され、outdated は originalLine にフォールバック
  assert.equal(shaped[1]!.isResolved, true);
  assert.equal(shaped[1]!.line, 9);
  assert.equal(shaped[1]!.comments.length, 1);
});

const WARNING_MARKER = '<!-- k8owl:finding {"severity":"warning","confidence":90} -->';

const resolvedThread = ({
  resolvedBy,
  comments,
  latest,
}: {
  resolvedBy: string | null;
  comments: { login: string; body: string }[];
  latest?: { login: string; body: string };
}) => ({
  id: 'PRRT_1',
  isResolved: true,
  isOutdated: false,
  resolvedBy: resolvedBy === null ? null : { login: resolvedBy },
  path: 'src/a.ts',
  line: 3,
  originalLine: 3,
  comments: {
    totalCount: comments.length,
    nodes: comments.map(({ login, body }, i) => ({ databaseId: 400 + i, author: { login }, body })),
  },
  latest: {
    nodes: [latest ?? comments.at(-1)!].map(({ login, body }) => ({ author: { login }, body })),
  },
});

test('summarizeThreads: resolvedBy が k8owl 以外の login なら resolvedByOther、null（App が resolve）なら k8owl の resolve とみなす', () => {
  const root = { login: 'k35o-bot', body: `🟡 指摘\n\n${WARNING_MARKER}` };
  const { threads } = summarizeThreads(
    [
      resolvedThread({ resolvedBy: 'k8o', comments: [root] }),
      resolvedThread({ resolvedBy: null, comments: [root] }),
      resolvedThread({ resolvedBy: 'k35o-bot', comments: [root] }),
    ],
    BOT_NAME,
  );
  assert.deepEqual(
    threads.map((thread) => thread.resolvedByOther),
    [true, false, false],
  );
  assert.equal(threads[0]!.id, 'PRRT_1');
});

test('summarizeThreads: 最後のコメントが k8owl の受理マーカーのときだけ判定済みにする', () => {
  const root = { login: 'k35o-bot', body: `🟡 指摘\n\n${WARNING_MARKER}` };
  const reason = { login: 'k8o', body: '呼び出し元で検証しているので直しません' };
  const accepted = { login: 'k35o-bot', body: '確認しました: 呼び出し元で検証しています\n\n<!-- k8owl:resolution-accepted -->' };
  const isAccepted = (comments: { login: string; body: string }[]): boolean =>
    summarizeThreads([resolvedThread({ resolvedBy: 'k8o', comments })], BOT_NAME).threads[0]!.resolutionAccepted;
  assert.ok(isAccepted([root, reason, accepted]));
  assert.ok(!isAccepted([root, reason, accepted, { login: 'k8o', body: 'やはり別の理由です' }]));
  assert.ok(!isAccepted([root, { login: 'k8o', body: '<!-- k8owl:resolution-accepted -->' }]));
  assert.ok(!isAccepted([root, reason]));
});

test('summarizeThreads: 返信が多くて途中までしか取れなくても、最後のコメントで判定済みかを見る', () => {
  const root = { login: 'k35o-bot', body: `🟡 指摘\n\n${WARNING_MARKER}` };
  const { threads } = summarizeThreads(
    [
      resolvedThread({
        resolvedBy: 'k8o',
        comments: [root, { login: 'k8o', body: '直しません' }],
        latest: { login: 'k35o-bot', body: '確認しました\n\n<!-- k8owl:resolution-accepted -->' },
      }),
    ],
    BOT_NAME,
  );
  assert.equal(threads[0]!.resolutionAccepted, true);
});

test('summarizeThreads: 判定待ちのスレッドは会話を圧縮せず、他の解決済みスレッドより先に残す', () => {
  const root = { login: 'k35o-bot', body: `🟡 指摘\n\n${WARNING_MARKER}` };
  const { threads } = summarizeThreads(
    [
      resolvedThread({ resolvedBy: null, comments: [root, { login: 'k8o', body: '直しました' }] }),
      resolvedThread({ resolvedBy: 'k8o', comments: [root, { login: 'k8o', body: '直さない理由' }] }),
    ],
    BOT_NAME,
  );
  assert.equal(threads[0]!.resolvedByOther, true);
  assert.equal(threads[0]!.comments.length, 2);
  assert.equal(threads[1]!.comments.length, 1);
});

const threadWithRoot = (login: string, body: string) => ({
  isResolved: false,
  isOutdated: false,
  path: 'src/a.ts',
  line: 3,
  originalLine: 3,
  comments: { totalCount: 1, nodes: [{ databaseId: 301, author: { login }, body }] },
});

test('summarizeThreads: k8owl のスレッドは root コメントのマーカーから severity を読み、本文からは消す', () => {
  const { threads } = summarizeThreads(
    [threadWithRoot('k35o-bot', '🟡 例外が握りつぶされます\n\n<!-- k8owl:finding {"severity":"warning","confidence":90} -->')],
    BOT_NAME,
  );
  assert.equal(threads[0]!.severity, 'warning');
  assert.equal(threads[0]!.comments[0]!.body, '🟡 例外が握りつぶされます');
});

test('summarizeThreads: マーカーのないスレッド、廃止した praise、他人のスレッドは severity を持たない', () => {
  const { threads } = summarizeThreads(
    [
      threadWithRoot('k35o-bot', '🔴 マーカー導入前の指摘'),
      threadWithRoot('k35o-bot', '👍 <!-- k8owl:finding {"severity":"praise","confidence":90} -->'),
      threadWithRoot('k8o', '<!-- k8owl:finding {"severity":"critical","confidence":95} -->'),
    ],
    BOT_NAME,
  );
  assert.deepEqual(
    threads.map((thread) => thread.severity),
    [null, null, null],
  );
});

const SHA_A = '1ccd45e77abc80ae230ebcff2c38306e53725b3a';
const SHA_B = 'c00c40f6a263b3d8c70b4527293d07cf1c07dd76';
const SHA_C = '8b50b8d805a1a38de7dc27dd6cdb11e7272ca9e5';
const SHA_D = 'fadaff11212aed121849f0a96cf680a5976f5962';

// k35o/html-nest の PR 89（k35o/k8owl の digest 更新）の patch
const HTML_NEST_89_PATCH = [
  '@@ -11,7 +11,7 @@ on:',
  ' jobs:',
  '   k8owl:',
  "     if: ${{ github.event_name != 'issue_comment' || startsWith(github.event.comment.body, '/k8owl') }}",
  `-    uses: k35o/k8owl/.github/workflows/review.yml@${SHA_A} # main`,
  `+    uses: k35o/k8owl/.github/workflows/review.yml@${SHA_B} # main`,
  '     with:',
  '       instructions: default,typescript',
  '     secrets: inherit',
].join('\n');

test('findDigestUpdates: reusable workflow の commit SHA だけが変わる更新を、リポジトリと前後の commit で返す', () => {
  assert.deepEqual(findDigestUpdates([HTML_NEST_89_PATCH]), [{ repo: 'k35o/k8owl', from: SHA_A, to: SHA_B }]);
});

test('findDigestUpdates: 版のコメントも変わる更新はリリースノートがあるので返さない', () => {
  const patch = [
    `-      - uses: actions/checkout@${SHA_A} # v4.1.0`,
    `+      - uses: actions/checkout@${SHA_B} # v4.2.0`,
  ].join('\n');

  assert.deepEqual(findDigestUpdates([patch]), []);
});

test('findDigestUpdates: サブパスのある action はリポジトリ単位で返し、版のコメントがない pin も対象にする', () => {
  const patch = [
    `-      - uses: github/codeql-action/init@${SHA_A}`,
    `+      - uses: github/codeql-action/init@${SHA_B}`,
  ].join('\n');

  assert.deepEqual(findDigestUpdates([patch]), [{ repo: 'github/codeql-action', from: SHA_A, to: SHA_B }]);
});

test('findDigestUpdates: 同じリポジトリの同じ更新が複数のファイル・行にあっても 1 つにまとめる', () => {
  const ci = [
    `-      - uses: actions/checkout@${SHA_A} # main`,
    `+      - uses: actions/checkout@${SHA_B} # main`,
  ].join('\n');
  const codeql = [
    `-      - uses: actions/checkout@${SHA_A} # main`,
    `-      - uses: github/codeql-action/init@${SHA_C} # main`,
    `-      - uses: github/codeql-action/analyze@${SHA_C} # main`,
    `+      - uses: actions/checkout@${SHA_B} # main`,
    `+      - uses: github/codeql-action/init@${SHA_D} # main`,
    `+      - uses: github/codeql-action/analyze@${SHA_D} # main`,
  ].join('\n');

  assert.deepEqual(findDigestUpdates([ci, codeql]), [
    { repo: 'actions/checkout', from: SHA_A, to: SHA_B },
    { repo: 'github/codeql-action', from: SHA_C, to: SHA_D },
  ]);
});

test('findDigestUpdates: commit SHA で pin していない参照は返さない', () => {
  const patch = [
    '-      - uses: actions/checkout@v4',
    '+      - uses: actions/checkout@v5',
    `-      - uses: docker://alpine@sha256:${'a'.repeat(64)}`,
    `+      - uses: docker://alpine@sha256:${'b'.repeat(64)}`,
    '-      - uses: ./.github/actions/setup',
    '+      - uses: ./.github/actions/setup-node',
  ].join('\n');

  assert.deepEqual(findDigestUpdates([patch]), []);
});

test('findDigestUpdates: compare API のパスに入るので、`..` をリポジトリ名にした参照は返さない', () => {
  const patch = [`-    uses: k35o/..@${SHA_A}`, `+    uses: k35o/..@${SHA_B}`].join('\n');

  assert.deepEqual(findDigestUpdates([patch]), []);
});

const RANGE = { repo: 'k35o/k8owl', from: SHA_A, to: SHA_B };

test('summarizeCompare: 新しい 30 件のコミットだけを古い順に残し、範囲全体の件数と比較結果を持つ', () => {
  const commits = Array.from({ length: 40 }, (_, i) => ({ sha: `sha-${i}`, commit: { message: `feat: change ${i}` } }));

  const { compare } = summarizeCompare(RANGE, { status: 'ahead', total_commits: 40, commits });

  assert.equal(compare?.status, 'ahead');
  assert.equal(compare?.totalCommits, 40);
  assert.equal(compare?.commits.length, 30);
  assert.deepEqual(compare?.commits[0], { sha: 'sha-10', message: 'feat: change 10' });
  assert.deepEqual(compare?.commits.at(-1), { sha: 'sha-39', message: 'feat: change 39' });
});

test('summarizeCompare: 1,000 文字を超えるコミットメッセージは切り詰めたことを示して切る', () => {
  const commits = [{ sha: 'sha-0', commit: { message: `feat: long\n\n${'a'.repeat(1500)}` } }];

  const { compare } = summarizeCompare(RANGE, { status: 'ahead', total_commits: 1, commits });

  assert.equal(compare?.commits[0]?.message, `feat: long\n\n${'a'.repeat(988)}…(truncated)`);
});

test('summarizeCompare: compare API を読めなかったときは compare を null にする', () => {
  assert.deepEqual(summarizeCompare(RANGE, null), { ...RANGE, compare: null });
});

type DiffFile = Parameters<typeof diffFingerprint>[0][number];

const diffFile = (filename: string, change: string, overrides: Partial<DiffFile> = {}): DiffFile => ({
  filename,
  status: 'modified',
  sha: `blob of ${change}`,
  patch: `@@ -1 +1 @@\n-base\n+${change}`,
  ...overrides,
});

/** `before` から `after` への差分だけを持つ、compare API の 1 件。 */
const pushed = (filename: string, before: string, after: string, overrides: Partial<DiffFile> = {}): DiffFile =>
  diffFile(filename, after, { patch: `@@ -1 +1 @@\n-${before}\n+${after}`, ...overrides });

const withoutPatch = (filename: string, sha: string): DiffFile => ({ filename, status: 'modified', sha });

const comparison = (files: DiffFile[], { status = 'ahead', mergeBase = 'fork point' } = {}) => ({
  status,
  merge_base_commit: { sha: mergeBase },
  files,
});

/** 前回と今の PR の差分から、読ませるファイルと、そのために書き出した diff の中身を求める。 */
const changedSince = ({
  before,
  now,
  since,
  reviewedDiff = diffFingerprint(before),
  hasForkMoved = false,
}: {
  before: DiffFile[];
  now: DiffFile[];
  since: ReturnType<typeof comparison> | null;
  reviewedDiff?: string | null;
  hasForkMoved?: boolean;
}) => {
  const deltaDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'k8owl-delta-')), 'delta');
  const { changed, left } = summarizeChangedSince({
    reviewed: comparison(before),
    reviewedDiff,
    since,
    files: now,
    forkPoint: hasForkMoved ? 'newer fork point' : 'fork point',
    deltaDir,
  });
  const contents = (files: { filename: string; hasPatch: boolean }[]) =>
    Object.fromEntries(
      files.map(({ filename, hasPatch }) => [
        filename,
        hasPatch ? fs.readFileSync(path.join(deltaDir, `${filename}.diff`), 'utf8') : null,
      ]),
    );
  return { changed: changed && contents(changed), left: contents(left) };
};

test('summarizeChangedSince: PR の差分が前回と変わったファイルだけを、前回からの interdiff をつけて挙げる', () => {
  const movedByBase = diffFile('src/b.ts', 'b');
  const result = changedSince({
    before: [diffFile('src/a.ts', 'a'), movedByBase],
    now: [diffFile('src/a.ts', 'a2'), { ...movedByBase, sha: 'merged', patch: movedByBase.patch!.replace('-1 +1', '-9 +9') }],
    since: comparison([diffFile('docs/guide.md', 'base'), pushed('src/a.ts', 'a', 'a2'), diffFile('src/b.ts', 'base')]),
    hasForkMoved: true,
  });
  assert.deepEqual(result, { changed: { 'src/a.ts': '@@ -1 +1 @@\n-a\n+a2\n' }, left: {} });
});

test('summarizeChangedSince: base を取り込んでいない push で触ったファイルは、変更の位置だけが動いていても挙げる', () => {
  const moved = diffFile('src/a.ts', 'a', { patch: '@@ -9 +9 @@\n-base\n+a' });
  const result = changedSince({
    before: [diffFile('src/a.ts', 'a')],
    now: [moved],
    since: comparison([diffFile('src/a.ts', 'since')]),
  });
  assert.deepEqual(result, { changed: { 'src/a.ts': '@@ -1 +1 @@\n-base\n+since\n' }, left: {} });
});

test('summarizeChangedSince: base の取り込みで PR の差分に新しく出た行が interdiff になければ、PR の diff も続けて読ませる', () => {
  const merge = (now: string) =>
    changedSince({
      before: [diffFile('src/a.ts', 'a')],
      now: [diffFile('src/a.ts', 'a2', { patch: now })],
      since: comparison([pushed('src/a.ts', 'a', 'a2')]),
      hasForkMoved: true,
    }).changed;
  const interdiff = '@@ -1 +1 @@\n-a\n+a2\n';
  assert.deepEqual(merge('@@ -1 +1 @@\n-base\n+a2'), { 'src/a.ts': interdiff });
  assert.deepEqual(
    merge('@@ -1,2 +1 @@\n-base\n-fixed on main\n+a2'),
    {
      'src/a.ts':
        interdiff +
        '# ここから下は、このファイルの PR の diff（base の変更と重なり、上の差分に出ない変更があるため）\n' +
        '@@ -1,2 +1 @@\n-base\n-fixed on main\n+a2\n',
    },
    'base が足した行を、取り込みのときに落とした',
  );
});

test('summarizeChangedSince: base の取り込みと一緒に PR に加わったファイルには、base の変更も混ざる interdiff をつけない', () => {
  const result = changedSince({
    before: [diffFile('src/a.ts', 'a')],
    now: [diffFile('src/a.ts', 'a'), diffFile('src/new.ts', 'new')],
    since: comparison([diffFile('src/new.ts', 'since')]),
    hasForkMoved: true,
  });
  assert.deepEqual(result, { changed: { 'src/new.ts': null }, left: {} });
});

test('summarizeChangedSince: PR が変えていたファイルを消したら、消えた変更が PR の diff には出ないので、interdiff をつけて挙げる', () => {
  const result = changedSince({
    before: [diffFile('src/a.ts', 'check')],
    now: [diffFile('src/a.ts', 'base', { status: 'removed', patch: '@@ -1 +0,0 @@\n-base' })],
    since: comparison([diffFile('src/a.ts', 'check', { status: 'removed', patch: '@@ -1 +0,0 @@\n-check' })]),
  });
  assert.deepEqual(result, { changed: { 'src/a.ts': '@@ -1 +0,0 @@\n-check\n' }, left: {} });
});

test('summarizeChangedSince: PR が消していたファイルを戻したら、失われた行が PR の diff に出るので、interdiff をつけない', () => {
  const result = changedSince({
    before: [diffFile('src/a.ts', 'base', { status: 'removed' })],
    now: [diffFile('src/a.ts', 'restored')],
    since: comparison([diffFile('src/a.ts', 'restored', { status: 'added', patch: '@@ -0,0 +1 @@\n+restored' })]),
  });
  assert.deepEqual(result, { changed: { 'src/a.ts': null }, left: {} });
});

test('summarizeChangedSince: patch のないファイルは、blob が前回と変わったものだけを挙げる', () => {
  const result = changedSince({
    before: [withoutPatch('logo.png', 'old'), withoutPatch('icon.png', 'same')],
    now: [withoutPatch('logo.png', 'new'), withoutPatch('icon.png', 'same')],
    since: comparison([withoutPatch('logo.png', 'new')]),
    hasForkMoved: true,
  });
  assert.deepEqual(result, { changed: { 'logo.png': null }, left: {} });
});

test('summarizeChangedSince: PR から抜けたファイルを、積んだだけの push なら前回からの差分を、base を取り込んだなら前回の時点の diff をつけて挙げる', () => {
  const push = (hasForkMoved: boolean) =>
    changedSince({
      before: [diffFile('src/a.ts', 'a'), diffFile('tests/a.test.ts', 'test', { status: 'added' })],
      now: [diffFile('src/a.ts', 'a')],
      since: comparison([diffFile('tests/a.test.ts', 'since', { status: 'removed' })]),
      hasForkMoved,
    });
  assert.deepEqual(push(false), { changed: {}, left: { 'tests/a.test.ts': '@@ -1 +1 @@\n-base\n+since\n' } });
  assert.deepEqual(push(true), { changed: {}, left: { 'tests/a.test.ts': '@@ -1 +1 @@\n-base\n+test\n' } });
});

test('summarizeChangedSince: 抜けたファイルにつけたのが、前回からの差分か、前回の時点の diff かを記録する', () => {
  const files = [diffFile('src/a.ts', 'a')];
  const leftPatch = (forkPoint: string) =>
    summarizeChangedSince({
      reviewed: comparison(files),
      reviewedDiff: diffFingerprint(files),
      since: comparison([]),
      files,
      forkPoint,
      deltaDir: os.tmpdir(),
    }).leftPatch;
  assert.equal(leftPatch('fork point'), 'interdiff');
  assert.equal(leftPatch('newer fork point'), 'reviewed');
});

test('summarizeChangedSince: base に同じ変更が入って PR から抜けたファイルは、中身が前回のままなので挙げない', () => {
  const result = changedSince({
    before: [diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b')],
    now: [diffFile('src/a.ts', 'a')],
    since: comparison([diffFile('docs/guide.md', 'base')]),
    hasForkMoved: true,
  });
  assert.deepEqual(result, { changed: {}, left: {} });
});

test('summarizeChangedSince: force push の比較に、base が取り込んだものとして前回と同じ中身で出る抜けたファイルも挙げない', () => {
  const removed = (sha: string) => diffFile('src/b.ts', 'b', { status: 'removed', sha });
  const leftAfter = (before: DiffFile, inBase: DiffFile) =>
    changedSince({
      before: [diffFile('src/a.ts', 'a'), before],
      now: [diffFile('src/a.ts', 'a')],
      since: comparison([diffFile('src/a.ts', 'a'), inBase], { status: 'diverged' }),
    }).left;
  assert.deepEqual(leftAfter(diffFile('src/b.ts', 'b'), diffFile('src/b.ts', 'b')), {});
  assert.deepEqual(leftAfter(removed('old'), removed('older')), {}, 'どちらも消しているとき');
  assert.deepEqual(leftAfter(diffFile('src/b.ts', 'b'), diffFile('src/b.ts', 'b2')), { 'src/b.ts': '@@ -1 +1 @@\n-base\n+b\n' });
  assert.deepEqual(leftAfter(diffFile('src/b.ts', 'b'), removed('blob of b')), { 'src/b.ts': '@@ -1 +1 @@\n-base\n+b\n' });
});

test('summarizeChangedSince: 比較が 300 件で切れたら、一覧にない抜けたファイルも、中身が変わったものとして挙げる', () => {
  const push = (count: number) =>
    changedSince({
      before: [diffFile('src/gone.ts', 'gone')],
      now: [],
      since: comparison(Array.from({ length: count }, (_, i) => diffFile(`docs/${i}.md`, 'base'))),
      hasForkMoved: true,
    }).left;
  assert.deepEqual(push(299), {});
  assert.deepEqual(push(300), { 'src/gone.ts': '@@ -1 +1 @@\n-base\n+gone\n' });
});

const renamed = (from: string, filename: string, change: string, overrides: Partial<DiffFile> = {}): DiffFile =>
  diffFile(filename, change, { status: 'renamed', previous_filename: from, ...overrides });

test('summarizeChangedSince: 前回のあとで rename したファイルは、新しい名前だけを、前回の名前からの interdiff をつけて挙げる', () => {
  const push = {
    before: [diffFile('src/old.ts', 'check')],
    now: [renamed('src/old.ts', 'src/new.ts', 'base', { patch: undefined })],
  };
  assert.deepEqual(
    changedSince({ ...push, since: comparison([renamed('src/old.ts', 'src/new.ts', 'base', { patch: '@@ -1 +1 @@\n-check\n+base' })]) }),
    { changed: { 'src/new.ts': '@@ -1 +1 @@\n-check\n+base\n' }, left: {} },
    '前回の変更を落としていて、PR の diff には出ない',
  );
});

test('summarizeChangedSince: base を取り込みながら、PR が変えていなかったファイルを rename したら、interdiff ではなく PR の diff を読ませる', () => {
  const now = [renamed('src/other.ts', 'src/a.ts', 'other')];
  const push = { now, since: comparison(now), hasForkMoved: true };
  assert.deepEqual(changedSince({ before: [], ...push }), { changed: { 'src/a.ts': null }, left: {} });
  assert.deepEqual(
    changedSince({ before: [diffFile('src/a.ts', 'a', { status: 'removed' })], ...push }),
    { changed: { 'src/a.ts': null }, left: {} },
    '前回は消していた名前に rename したとき',
  );
});

test('summarizeChangedSince: rename したファイルの前の名前が、PR に削除されたファイルとして出ていれば、それも挙げる', () => {
  const result = changedSince({
    before: [diffFile('src/old.ts', 'rewritten')],
    now: [diffFile('src/new.ts', 'rewritten', { status: 'added' }), diffFile('src/old.ts', 'base', { status: 'removed' })],
    since: comparison([renamed('src/old.ts', 'src/new.ts', 'rewritten', { patch: undefined })]),
  });
  assert.deepEqual(result, { changed: { 'src/new.ts': null, 'src/old.ts': null }, left: {} });
});

test('summarizeChangedSince: 前回の時点で rename しただけのファイルを消したら、前回の時点の diff にはない、消えた行をつけて挙げる', () => {
  const removed = { status: 'removed', patch: '@@ -1 +0,0 @@\n-base' };
  const result = changedSince({
    before: [renamed('src/old.ts', 'src/new.ts', 'base', { patch: undefined })],
    now: [diffFile('src/old.ts', 'base', removed)],
    since: comparison([diffFile('src/new.ts', 'base', removed)]),
  });
  assert.deepEqual(result, { changed: {}, left: { 'src/new.ts': '@@ -1 +0,0 @@\n-base\n' } });
});

test('summarizeChangedSince: rename を取り消して PR から抜けたファイルも挙げる', () => {
  const push = (hasForkMoved: boolean) =>
    changedSince({
      before: [diffFile('src/a.ts', 'a'), renamed('src/old.ts', 'src/new.ts', 'edit')],
      now: [diffFile('src/a.ts', 'a')],
      since: comparison([renamed('src/new.ts', 'src/old.ts', 'base', { patch: '@@ -1 +1 @@\n-edit\n+base' })]),
      hasForkMoved,
    });
  assert.deepEqual(push(false), { changed: {}, left: { 'src/old.ts': '@@ -1 +1 @@\n-edit\n+base\n' } });
  assert.deepEqual(push(true), { changed: {}, left: { 'src/new.ts': '@@ -1 +1 @@\n-base\n+edit\n' } });
});

test('summarizeChangedSince: force push で rename したファイルは、中身が前回と違えば、前回の名前も抜けたファイルとして挙げる', () => {
  const push = (now: DiffFile) =>
    changedSince({ before: [diffFile('src/old.ts', 'check')], now: [now], since: comparison([now], { status: 'diverged' }) });
  assert.deepEqual(push(renamed('src/old.ts', 'src/new.ts', 'check')), { changed: { 'src/new.ts': null }, left: {} });
  assert.deepEqual(push(renamed('src/old.ts', 'src/new.ts', 'base', { patch: undefined })), {
    changed: { 'src/new.ts': null },
    left: { 'src/old.ts': '@@ -1 +1 @@\n-base\n+check\n' },
  });
});

test('summarizeChangedSince: force push で消えた変更は比較に出ないので、interdiff をつけず、抜けたファイルも挙げる', () => {
  const before = [diffFile('src/a.ts', 'a2'), diffFile('src/b.ts', 'b'), diffFile('src/gone.ts', 'gone')];
  const now = [diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b')];
  const expected = { changed: { 'src/a.ts': null }, left: { 'src/gone.ts': '@@ -1 +1 @@\n-base\n+gone\n' } };
  assert.deepEqual(changedSince({ before, now, since: comparison([], { status: 'behind' }) }), expected);
  assert.deepEqual(changedSince({ before, now, since: comparison(now, { status: 'diverged' }) }), expected, '比較に PR の全ファイルが出るとき');
});

test('summarizeChangedSince: commit が同じで base だけを付け替えた PR は、差分が変わったファイルだけを挙げる', () => {
  const result = changedSince({
    before: [diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b'), diffFile('src/lower.ts', 'lower')],
    now: [diffFile('src/a.ts', 'a and lower'), diffFile('src/b.ts', 'b')],
    since: comparison([], { status: 'identical' }),
    hasForkMoved: true,
  });
  assert.deepEqual(result, { changed: { 'src/a.ts': null }, left: {} });
});

test('summarizeChangedSince: 前回との比較に失敗しても、PR の差分どうしで変わったファイルを挙げる', () => {
  const result = changedSince({
    before: [diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b'), diffFile('src/gone.ts', 'gone')],
    now: [diffFile('src/a.ts', 'a2'), diffFile('src/b.ts', 'b')],
    since: null,
  });
  assert.deepEqual(result, { changed: { 'src/a.ts': null }, left: { 'src/gone.ts': '@@ -1 +1 @@\n-base\n+gone\n' } });
});

const huge = Array.from({ length: 302 }, (_, i) => diffFile(`src/${i}.ts`, `${i}`));
const cutOff = { before: huge.slice(0, 300), reviewedDiff: diffFingerprint(huge) };

test('summarizeChangedSince: 前回の差分が 300 件で切れて返る PR でも、前回の commit に積んだだけの push なら、触ったファイルだけを挙げる', () => {
  const result = changedSince({
    ...cutOff,
    now: [diffFile('src/0.ts', 'edited'), ...huge.slice(2, 300), diffFile('src/300.ts', 'edited')],
    since: comparison([
      pushed('src/0.ts', '0', 'edited'),
      pushed('src/1.ts', '1', 'base'),
      pushed('src/300.ts', '300', 'edited'),
      pushed('src/301.ts', '301', 'base'),
    ]),
  });
  assert.deepEqual(result, {
    changed: { 'src/0.ts': '@@ -1 +1 @@\n-0\n+edited\n', 'src/300.ts': '@@ -1 +1 @@\n-300\n+edited\n' },
    left: { 'src/1.ts': '@@ -1 +1 @@\n-1\n+base\n', 'src/301.ts': '@@ -1 +1 @@\n-301\n+base\n' },
  });
});

test('summarizeChangedSince: 前回の差分が 300 件で切れて返る PR は、比較に出ない変更がありうるなら全体を読ませる', () => {
  const edit = pushed('src/0.ts', '0', 'edited');
  const docs = Array.from({ length: 299 }, (_, i) => diffFile(`docs/${i}.md`, 'docs'));
  const isWhole = (since: ReturnType<typeof comparison> | null, hasForkMoved = false) =>
    changedSince({ ...cutOff, now: [diffFile('src/0.ts', 'edited'), ...huge.slice(1)], since, hasForkMoved }).changed === null;
  assert.equal(isWhole(comparison([edit, ...docs.slice(1)])), false, '積んだだけの push で、比較が 299 件');
  assert.equal(isWhole(comparison([edit, ...docs])), true, '比較も 300 件で切れた');
  assert.equal(isWhole(comparison([edit], { status: 'diverged' })), true, 'force push');
  assert.equal(isWhole(comparison([edit]), true), true, 'base の取り込みか付け替え');
  assert.equal(isWhole(null), true, '比較できない');
});

test('summarizeChangedSince: 前回のレビューが見た差分を取り直せなければ PR 全体を読ませ、わかる範囲で抜けたファイルを挙げる', () => {
  const now = [diffFile('src/0.ts', 'edited'), ...huge.slice(2)];
  const since = comparison(['src/0.ts', 'src/1.ts'].map((name) => diffFile(name, 'since')));
  assert.deepEqual(
    changedSince({ ...cutOff, now, since, hasForkMoved: true }),
    { changed: null, left: { 'src/1.ts': '@@ -1 +1 @@\n-base\n+1\n' } },
    'compare API が 300 件で切ったとき',
  );
  assert.deepEqual(
    summarizeChangedSince({
      reviewed: null,
      reviewedDiff: diffFingerprint(huge),
      since,
      files: now,
      forkPoint: null,
      deltaDir: os.tmpdir(),
    }),
    { deltaDir: os.tmpdir(), changed: null, left: [], leftPatch: 'reviewed' },
    'compare API を読めなかったとき',
  );
});

test('summarizeChangedSince: 変わったファイルが 200 件を超えたら PR 全体を読ませ、抜けたファイルと、interdiff を読まない rename の前の名前を挙げる', () => {
  const push = (count: number, hasForkMoved = true) => {
    const now = [
      renamed('src/old.ts', 'src/new.ts', 'base'),
      ...Array.from({ length: count - 1 }, (_, i) => diffFile(`src/${i}.ts`, 'new')),
    ];
    const { changed, left } = changedSince({
      before: [diffFile('src/gone.ts', 'gone'), diffFile('src/old.ts', 'check')],
      now,
      since: comparison([diffFile('src/gone.ts', 'base'), ...now]),
      hasForkMoved,
    });
    return { changed: changed && Object.keys(changed).length, left: Object.keys(left) };
  };
  assert.deepEqual(push(200), { changed: 200, left: ['src/gone.ts'] });
  assert.deepEqual(push(201), { changed: null, left: ['src/gone.ts', 'src/old.ts'] });
  assert.deepEqual(push(201, false), { changed: null, left: ['src/gone.ts'] }, '積んだだけの push では、比較に出た名前だけ');
});

test('filesTouchedSince: PR の差分が変わらなくても、base の取り込みで中身が変わったファイルを挙げる', () => {
  const since = comparison([diffFile('docs/guide.md', 'base'), diffFile('src/a.ts', 'base')]);
  const files = [diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b')];
  assert.deepEqual(filesTouchedSince({ reviewed: comparison(files), since, files }), ['docs/guide.md', 'src/a.ts']);
});

test('filesTouchedSince: force push で積み直した PR は比較に全部のファイルが出るので、中身が前回と同じものを除く', () => {
  const files = [diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b2'), diffFile('src/new.ts', 'new')];
  const reviewed = comparison([diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b')]);
  const since = comparison(files, { status: 'diverged' });
  assert.deepEqual(filesTouchedSince({ reviewed, since, files }), ['src/b.ts', 'src/new.ts']);
});

test('filesTouchedSince: 消したファイルも、中身が変わったものとして挙げる', () => {
  const reviewed = comparison([diffFile('src/a.ts', 'a')]);
  const since = comparison([diffFile('src/a.ts', 'a', { status: 'removed' })]);
  assert.deepEqual(filesTouchedSince({ reviewed, since, files: [] }), ['src/a.ts'], 'API は、消したファイルにも元の blob を返す');
});

test('filesTouchedSince: 比較が 300 件で切れたら、一覧にない PR のファイルは blob で見分け、前回の差分にもなければ挙げない', () => {
  const docs = Array.from({ length: 300 }, (_, i) => diffFile(`docs/${i}.md`, 'base'));
  const touched = filesTouchedSince({
    reviewed: comparison([diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b')]),
    since: comparison(docs),
    files: [diffFile('src/a.ts', 'a2'), diffFile('src/b.ts', 'b'), diffFile('src/unknown.ts', 'c')],
  });
  assert.deepEqual(touched?.slice(300), ['src/a.ts']);
});

test('filesTouchedSince: compare API を読めなかったときは null にする', () => {
  assert.equal(filesTouchedSince({ reviewed: null, since: null, files: [diffFile('src/a.ts', 'a')] }), null);
});

/** 前回のレビューが `before` を見た PR で collect-context.ts を動かす。`gh` は用意した応答だけを返す。 */
const collect = ({
  before,
  files,
  headSha,
  meta = {},
  compare = {},
  env = {},
}: {
  before: DiffFile[];
  files: DiffFile[];
  headSha: string;
  meta?: Record<string, unknown>;
  compare?: Record<string, object>;
  env?: Record<string, string>;
}) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'k8owl-collect-'));
  const marker = JSON.stringify({ sha: SHA_A, base: SHA_C, diff: diffFingerprint(before), unread: [], ...meta });
  const connection = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
  const pullRequest = {
    reviews: connection([{ author: { login: 'k35o-bot' }, state: 'COMMENTED', body: `<!-- k8owl:meta ${marker} -->` }]),
    reviewThreads: connection([]),
    comments: connection([]),
    closingIssuesReferences: connection([]),
    commits: connection([]),
  };
  const replies = {
    graphql: { data: { repository: { pullRequest } } },
    'repos/k35o/example/pulls/7': { base: { sha: SHA_D } },
    'repos/k35o/example/pulls/7/files?per_page=100&page=1': files,
    ...Object.fromEntries(Object.entries(compare).map(([range, reply]) => [`repos/k35o/example/compare/${range}`, reply])),
  };
  fs.writeFileSync(path.join(outDir, 'replies.json'), JSON.stringify(replies));
  fs.writeFileSync(
    path.join(outDir, 'gh'),
    `#!${process.execPath}
const reply = require(process.env.GH_REPLIES)[process.argv[3]];
if (!reply) throw new Error('unexpected gh call: ' + process.argv.slice(2).join(' '));
process.stdout.write(JSON.stringify(reply));
`,
    { mode: 0o755 },
  );
  const run = spawnSync(process.execPath, [new URL('../scripts/collect-context.ts', import.meta.url).pathname], {
    encoding: 'utf8',
    env: {
      PATH: `${outDir}${path.delimiter}${process.env.PATH ?? ''}`,
      GH_REPLIES: path.join(outDir, 'replies.json'),
      REPO: 'k35o/example',
      PR_NUMBER: '7',
      BOT_NAME,
      HEAD_SHA: headSha,
      OUT_DIR: outDir,
      GITHUB_OUTPUT: path.join(outDir, 'output'),
      ...env,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  return { outDir, context: JSON.parse(fs.readFileSync(path.join(outDir, 'context.json'), 'utf8')) };
};

test('collect-context: 前回のレビューが見た差分を、記録した base との比較で取り直し、今の PR の差分と比べる', () => {
  const before = [diffFile('src/a.ts', 'a'), diffFile('tests/a.test.ts', 'test')];
  const { context, outDir } = collect({
    before,
    files: [diffFile('src/a.ts', 'a2')],
    headSha: SHA_B,
    compare: {
      [`${SHA_C}...${SHA_A}`]: comparison(before, { status: 'diverged' }),
      [`${SHA_A}...${SHA_B}`]: comparison([
        diffFile('src/a.ts', 'since'),
        diffFile('tests/a.test.ts', 'since', { status: 'removed' }),
      ]),
      [`${SHA_D}...${SHA_B}`]: comparison([], { status: 'diverged', mergeBase: 'newer fork point' }),
    },
  });
  assert.equal(context.lastReviewedSha, SHA_A);
  assert.equal(context.baseSha, SHA_D, '次の再レビューのために、今の base を残す');
  assert.deepEqual(context.changedSinceLastReview, {
    deltaDir: path.join(outDir, 'delta'),
    changed: [{ filename: 'src/a.ts', hasPatch: true }],
    left: [{ filename: 'tests/a.test.ts', hasPatch: true }],
    leftPatch: 'reviewed',
  });
  assert.deepEqual(context.touchedSinceLastReview, ['src/a.ts', 'tests/a.test.ts']);
});

test('collect-context: 前回の差分が途中で切れていても、今の base との分岐点が前回と同じなら、push が触ったファイルだけを読ませる', () => {
  const lastFiles = [diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b')];
  const changedAfter = (mergeBase: string) =>
    collect({
      before: lastFiles,
      files: [diffFile('src/a.ts', 'a2'), diffFile('src/b.ts', 'b')],
      headSha: SHA_B,
      compare: {
        [`${SHA_C}...${SHA_A}`]: comparison(lastFiles.slice(0, 1), { status: 'diverged' }),
        [`${SHA_A}...${SHA_B}`]: comparison([pushed('src/a.ts', 'a', 'a2')], { mergeBase: SHA_A }),
        [`${SHA_D}...${SHA_B}`]: comparison([], { status: 'diverged', mergeBase }),
      },
    }).context.changedSinceLastReview.changed;
  assert.deepEqual(changedAfter('fork point'), [{ filename: 'src/a.ts', hasPatch: true }]);
  assert.equal(changedAfter('newer fork point'), null);
});

test('collect-context: base を記録していないマーカーからは PR 全体を読ませ、変わっていないファイルのスレッドは閉じさせない', () => {
  const { context, outDir } = collect({
    before: [diffFile('src/a.ts', 'a'), diffFile('src/b.ts', 'b')],
    files: [diffFile('src/a.ts', 'a2'), diffFile('src/b.ts', 'b')],
    headSha: SHA_B,
    meta: { base: undefined },
    compare: { [`${SHA_A}...${SHA_B}`]: comparison([diffFile('src/a.ts', 'since')]) },
  });
  assert.deepEqual(context.changedSinceLastReview, {
    deltaDir: path.join(outDir, 'delta'),
    changed: null,
    left: [],
    leftPatch: 'reviewed',
  });
  assert.deepEqual(context.touchedSinceLastReview, ['src/a.ts']);
});

test('collect-context: compare API の応答に files がなければ、比べられなかったものとして PR 全体を読ませる', () => {
  const { context } = collect({
    before: [diffFile('src/a.ts', 'a')],
    files: [diffFile('src/a.ts', 'a2')],
    headSha: SHA_B,
    compare: { [`${SHA_C}...${SHA_A}`]: { status: 'ahead' }, [`${SHA_A}...${SHA_B}`]: { status: 'ahead' } },
  });
  assert.equal(context.changedSinceLastReview.changed, null);
  assert.equal(context.touchedSinceLastReview, null);
});

test('collect-context: commit も差分も前回と同じなら、どのファイルも変わっていないと記録する', () => {
  const files = [diffFile('src/a.ts', 'a')];
  const { context } = collect({ before: files, files, headSha: SHA_A, env: { ON_DEMAND: 'true' } });
  assert.equal(context.sameAsLastReview, true);
  assert.deepEqual(context.touchedSinceLastReview, []);
});
