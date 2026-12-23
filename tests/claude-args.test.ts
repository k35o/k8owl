import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

const ROOT = new URL('..', import.meta.url).pathname;

function claudeArgsScript(): string {
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/review.yml'), 'utf8');
  const run = /- id: claude-args\n[\s\S]*?\n {8}run: \|\n((?: {10}.*\n|\n)+)/.exec(workflow)?.[1];
  assert.ok(run, 'review.yml に claude-args ステップの run がない');
  return run;
}

function runClaudeArgsStep(t: TestContext, mode: 'review' | 'convo'): Record<string, string> {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'k8owl-claude-args-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, 'scripts/schemas'), path.join(temp, 'k8owl-src/scripts/schemas'), { recursive: true });
  const output = path.join(temp, 'output');
  execFileSync('bash', ['-c', claudeArgsScript()], {
    env: { ...process.env, MODE: mode, MODEL: 'sonnet', RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
  });
  const heredocs = fs.readFileSync(output, 'utf8').matchAll(/^(\w+)<<(\S+)\n([\s\S]*?)\n\2$/gm);
  return Object.fromEntries([...heredocs].map(([, name, , value]) => [name, value]));
}

const deniedTools = (args: string | undefined): string[] | undefined =>
  /^--disallowedTools "(.*)"$/m.exec(args ?? '')?.[1]?.split(',');

test('gh pr diff を使えないのはレビューのセッションだけで、会話と検証のセッションでは使える', (t) => {
  const review = runClaudeArgsStep(t, 'review');
  const convo = runClaudeArgsStep(t, 'convo');

  assert.deepEqual(deniedTools(review.claude_args), ['Read(./.git/**)', 'Grep(./.git/**)', 'Bash(gh pr diff:*)']);
  assert.deepEqual(deniedTools(review.verify_args), ['Read(./.git/**)', 'Grep(./.git/**)']);
  assert.deepEqual(deniedTools(convo.claude_args), ['Read(./.git/**)', 'Grep(./.git/**)']);
});
