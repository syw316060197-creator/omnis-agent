import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitDiff, readTextFile, safeProjectGitDiff } from '../src/server/files.ts'

async function temporaryDirectory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'omnis-git-diff-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
async function git(root: string, ...args: string[]) {
  return promisify(execFile)('git', ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', ...args], {
    cwd: root, windowsHide: true, timeout: 10000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  })
}

test('project reads reject non-regular paths before opening them', async t => {
  const root = await temporaryDirectory(t)
  await mkdir(join(root, 'directory'))
  await assert.rejects(readTextFile(root, 'directory'), /regular file/i)
  if (process.platform === 'win32') await assert.rejects(readTextFile(root, 'NUL'), /not found|regular file/i)
})

test('an unborn repository shows staged content and subsequent working-tree edits', async t => {
  const root = await temporaryDirectory(t)
  await git(root, 'init')
  await writeFile(join(root, 'hello.txt'), 'staged hello\n')
  await git(root, 'add', '--', 'hello.txt')
  await writeFile(join(root, 'hello.txt'), 'staged hello\nworking hello\n')
  await writeFile(join(root, 'untracked.txt'), 'not part of a tracked diff\n')
  const result = await gitDiff(root)
  assert.match(result.diff, /new file mode/)
  assert.match(result.diff, /\+staged hello/)
  assert.match(result.diff, /\+working hello/)
  assert.doesNotMatch(result.diff, /untracked.txt/)
  assert.equal(result.truncated, false)
})

test('ordinary repositories retain the combined staged and unstaged diff against HEAD', async t => {
  const root = await temporaryDirectory(t)
  await git(root, 'init')
  await writeFile(join(root, 'tracked.txt'), 'original\n')
  await git(root, 'add', '--', 'tracked.txt')
  await git(root, '-c', 'user.name=Omnis Test', '-c', 'user.email=omnis-test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial test content')
  assert.deepEqual(await gitDiff(root), { diff: '', truncated: false })
  await writeFile(join(root, 'tracked.txt'), 'original\nstaged edit\n')
  await git(root, 'add', '--', 'tracked.txt')
  await writeFile(join(root, 'tracked.txt'), 'original\nstaged edit\nworking edit\n')
  const result = await gitDiff(root)
  assert.match(result.diff, /\+staged edit/)
  assert.match(result.diff, /\+working edit/)
  assert.equal((result.diff.match(/diff --git/g) ?? []).length, 1)
  assert.equal(result.truncated, false)
})

test('non-Git folders and empty unborn repositories have an empty diff', async t => {
  const root = await temporaryDirectory(t)
  assert.deepEqual(await gitDiff(root), { diff: '', truncated: false })
  await git(root, 'init')
  assert.deepEqual(await gitDiff(root), { diff: '', truncated: false })
})

test('unexpected Git failures are reported instead of appearing as clean workspaces', async t => {
  const root = await temporaryDirectory(t)
  await git(root, 'init')
  await writeFile(join(root, '.git', 'config'), '[invalid configuration\n')
  await assert.rejects(gitDiff(root), /bad config|git.*fail/i)
})

test('unborn repository diffs retain display and process-output limits', async t => {
  const root = await temporaryDirectory(t)
  await git(root, 'init')
  await writeFile(join(root, 'large.txt'), 'content line\n'.repeat(22000))
  await git(root, 'add', '--', 'large.txt')
  const visible = await gitDiff(root)
  assert.equal(visible.diff.length, 262144)
  assert.equal(visible.truncated, true)
  await writeFile(join(root, 'large.txt'), 'content line\n'.repeat(50000))
  await git(root, 'add', '--', 'large.txt')
  const bounded = await gitDiff(root)
  assert.equal(bounded.truncated, true)
  assert.ok(bounded.diff.length <= 262144)
})

test('Git diff honors cancellation and a bounded execution deadline', async t => {
  const root = await temporaryDirectory(t)
  await git(root, 'init')
  await assert.rejects(gitDiff(root, AbortSignal.abort()), /cancelled/)
  await assert.rejects(gitDiff(root, undefined, 0), /timed out/)
})

test('project Git diff ignores environment repository overrides', async t => {
  const root = await temporaryDirectory(t)
  const outside = await temporaryDirectory(t)
  await git(root, 'init')
  await git(outside, 'init')
  await writeFile(join(outside, 'outside.txt'), 'outside secret\n')
  await git(outside, 'add', '--', 'outside.txt')
  await git(outside, '-c', 'user.name=Omnis Test', '-c', 'user.email=omnis-test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'outside')
  const previous = process.env.GIT_DIR
  try {
    process.env.GIT_DIR = join(outside, '.git')
    const result = await safeProjectGitDiff(root)
    assert.deepEqual(result, { diff: '', truncated: false })
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = previous
  }
})

test('project Git diff includes tracked files removed from the index', async t => {
  const root = await temporaryDirectory(t)
  await git(root, 'init')
  await writeFile(join(root, 'removed.txt'), 'to be removed\n')
  await git(root, 'add', '--', 'removed.txt')
  await git(root, '-c', 'user.name=Omnis Test', '-c', 'user.email=omnis-test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial test content')
  await git(root, 'rm', '--', 'removed.txt')
  const result = await safeProjectGitDiff(root)
  assert.match(result.diff, /removed\.txt/)
  assert.match(result.diff, /-to be removed/)
})

test('project Git diff includes staged-only and staged-plus-working changes in an unborn repository', async t => {
  const root = await temporaryDirectory(t)
  await git(root, 'init')
  await writeFile(join(root, 'staged-only.txt'), 'staged only\n')
  await writeFile(join(root, 'staged-working.txt'), 'index content\n')
  await git(root, 'add', '--', 'staged-only.txt', 'staged-working.txt')
  await writeFile(join(root, 'staged-working.txt'), 'index content\nworking content\n')
  const result = await safeProjectGitDiff(root)
  assert.match(result.diff, /staged-only\.txt/)
  assert.match(result.diff, /\+staged only/)
  assert.match(result.diff, /staged-working\.txt/)
  assert.match(result.diff, /\+index content/)
  assert.match(result.diff, /\+working content/)
  assert.doesNotMatch(result.diff, /(?:a|b)\/(?:empty|old|new)\//)
  assert.equal(result.truncated, false)
})

test('project Git diff bounds oversized tracked snapshots', async t => {
  const root = await temporaryDirectory(t)
  await git(root, 'init')
  await writeFile(join(root, 'large.txt'), 'x'.repeat(2 * 1024 * 1024 + 1))
  await git(root, 'add', '--', 'large.txt')
  await git(root, '-c', 'user.name=Omnis Test', '-c', 'user.email=omnis-test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'large')
  await writeFile(join(root, 'large.txt'), 'y'.repeat(2 * 1024 * 1024 + 1))
  const result = await safeProjectGitDiff(root)
  assert.equal(result.truncated, true)
  assert.ok(Buffer.byteLength(result.diff, 'utf8') <= 262144)
})
