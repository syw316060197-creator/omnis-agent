import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { runProcess } from '../src/server/process.js'
import { createCodingChild, finishCodingChild, integrateCoding, prepareCoding } from '../src/server/coding-worktrees.js'

const signal = () => new AbortController().signal
const pathKey = (path: string) => resolve(path).replace(/[\\/]+$/, '').replace(/[\\/]/g, '\\').toLocaleLowerCase('en-US')

async function git(root: string, args: string[], expected = 0): Promise<string> {
  const result = await runProcess('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', ...args], { cwd: root, timeoutMs: 15000, maxOutputBytes: 65536 })
  assert.equal(result.code, expected, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

async function fixture(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'omnis coding project '))
  await git(tmpdir(), ['init', root])
  await writeFile(join(root, 'README.md'), 'base\n')
  await mkdir(join(root, 'nested'))
  await writeFile(join(root, 'nested', 'marker.txt'), 'nested\n')
  await git(root, ['add', '--', 'README.md', 'nested/marker.txt'])
  await git(root, ['commit', '--no-gpg-sign', '-m', 'fixture base'])
  return {
    root,
    cleanup: async () => {
      const worktreeList = await git(root, ['worktree', 'list', '--porcelain'])
      const linked = worktreeList.split(/\r?\n/).filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length)).filter(path => pathKey(path) !== pathKey(root))
      for (const path of linked) await git(root, ['worktree', 'remove', '--force', path])
      const scratchParents = new Set(linked.map(path => dirname(dirname(path))))
      await rm(root, { recursive: true, force: true })
      for (const path of scratchParents) await rm(path, { recursive: true, force: true })
    },
  }
}

test('coding children stay detached from a clean pinned source and integrate snapshots in an isolated branch', { timeout: 60000 }, async () => {
  const f = await fixture()
  try {
    const indexPath = await git(f.root, ['rev-parse', '--git-path', 'index'])
    const indexFile = indexPath.startsWith('/') || /^[a-z]:[\\/]/i.test(indexPath) ? indexPath : join(f.root, indexPath)
    const originalIndex = await readFile(indexFile)
    const base = await prepareCoding(f.root, 'parallel turn / with spaces', signal())
    const originalBranch = await git(f.root, ['symbolic-ref', '--short', 'HEAD'])
    assert.deepEqual(await readFile(indexFile), originalIndex, 'preparation leaves the source index byte-for-byte unchanged')
    const plannedChildren: string[] = []
    const [one, two] = await Promise.all([
      createCodingChild(f.root, 'parallel turn / with spaces', 1, base, signal(), path => plannedChildren.push(path)),
      createCodingChild(f.root, 'parallel turn / with spaces', 2, base, signal(), path => plannedChildren.push(path)),
    ])
    assert.deepEqual(new Set(plannedChildren), new Set([one, two]))
    assert.notEqual(one, two)
    assert.notEqual(one.toLowerCase().startsWith(f.root.toLowerCase()), true)
    assert.equal(await git(one, ['rev-parse', 'HEAD']), base)
    assert.equal(await git(two, ['rev-parse', 'HEAD']), base)

    await writeFile(join(one, 'README.md'), 'first child\n')
    await git(one, ['add', '--', 'README.md'])
    await git(one, ['commit', '--no-gpg-sign', '-m', 'engine committed first edit'])
    await writeFile(join(one, 'new file.txt'), 'snapshot this untracked file\n')
    await writeFile(join(two, 'second.txt'), 'second child\n')

    const [firstResult, secondResult] = await Promise.all([
      finishCodingChild(one, base, signal()),
      finishCodingChild(two, base, signal()),
    ])
    assert.match(firstResult.summary, /file/i)
    assert.match(secondResult.summary, /file/i)
    assert.equal(await git(f.root, ['rev-parse', 'HEAD']), base)
    assert.equal(await git(f.root, ['symbolic-ref', '--short', 'HEAD']), originalBranch)
    assert.equal(await git(f.root, ['status', '--porcelain', '--untracked-files=all']), '')

    let plannedIntegration: { path: string; branch?: string } | undefined
    const integrated = await integrateCoding(f.root, 'parallel turn / with spaces', base, [firstResult.commit, secondResult.commit], signal(), (path, branch) => { plannedIntegration = { path, branch } })
    assert.equal(plannedIntegration?.branch, integrated.branch)
    assert.equal(plannedIntegration?.path.includes('integration-'), true)
    assert.ok(integrated.summary.includes(plannedIntegration?.path ?? ''))
    assert.match(integrated.branch, /^omnis-coding-/)
    assert.match(integrated.summary, /file/i)
    assert.ok(integrated.commit)
    assert.equal(await git(f.root, ['rev-parse', 'HEAD']), base)
    assert.equal(await git(f.root, ['symbolic-ref', '--short', 'HEAD']), originalBranch)
    assert.equal(await git(f.root, ['status', '--porcelain', '--untracked-files=all']), '')
    assert.deepEqual(await readFile(indexFile), originalIndex, 'source index remains byte-for-byte unchanged')
    assert.equal(await readFile(join(f.root, 'README.md'), 'utf8'), 'base\n')
  } finally { await f.cleanup() }
})

test('preparation and integration reject dirty sources and a moved pinned base without changing source state', { timeout: 60000 }, async () => {
  const dirty = await fixture()
  try {
    const before = await git(dirty.root, ['rev-parse', 'HEAD'])
    await writeFile(join(dirty.root, 'staged.txt'), 'staged\n')
    await git(dirty.root, ['add', '--', 'staged.txt'])
    await writeFile(join(dirty.root, 'untracked.txt'), 'untracked\n')
    await assert.rejects(prepareCoding(dirty.root, 'dirty turn', signal()), /clean/i)
    assert.equal(await git(dirty.root, ['rev-parse', 'HEAD']), before)
    assert.notEqual(await git(dirty.root, ['status', '--porcelain', '--untracked-files=all']), '')
  } finally { await dirty.cleanup() }

  const moved = await fixture()
  try {
    const base = await prepareCoding(moved.root, 'moved turn', signal())
    await writeFile(join(moved.root, 'later.txt'), 'later commit\n')
    await git(moved.root, ['add', '--', 'later.txt'])
    await git(moved.root, ['commit', '--no-gpg-sign', '-m', 'move source head'])
    const movedHead = await git(moved.root, ['rev-parse', 'HEAD'])
    const branch = await git(moved.root, ['symbolic-ref', '--short', 'HEAD'])
    await assert.rejects(integrateCoding(moved.root, 'moved turn', base, [], signal()), /base|pinned|changed/i)
    assert.equal(await git(moved.root, ['rev-parse', 'HEAD']), movedHead)
    assert.equal(await git(moved.root, ['symbolic-ref', '--short', 'HEAD']), branch)
    assert.equal(await git(moved.root, ['status', '--porcelain', '--untracked-files=all']), '')
  } finally { await moved.cleanup() }

  const dirtyAtIntegration = await fixture()
  try {
    const base = await prepareCoding(dirtyAtIntegration.root, 'dirty integration', signal())
    const child = await createCodingChild(dirtyAtIntegration.root, 'dirty integration', 1, base, signal())
    await writeFile(join(child, 'child.txt'), 'child\n')
    const commit = await finishCodingChild(child, base, signal())
    await writeFile(join(dirtyAtIntegration.root, 'local-edit.txt'), 'leave this alone\n')
    const sourceHead = await git(dirtyAtIntegration.root, ['rev-parse', 'HEAD'])
    const sourceState = await git(dirtyAtIntegration.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    await assert.rejects(integrateCoding(dirtyAtIntegration.root, 'dirty integration', base, [commit.commit], signal()), /clean/i)
    assert.equal(await git(dirtyAtIntegration.root, ['rev-parse', 'HEAD']), sourceHead)
    assert.equal(await git(dirtyAtIntegration.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']), sourceState)
  } finally { await dirtyAtIntegration.cleanup() }
})

test('a merge conflict is reported with its retained recovery worktree and leaves the source untouched', { timeout: 60000 }, async () => {
  const f = await fixture()
  try {
    const base = await prepareCoding(f.root, 'conflict turn', signal())
    const one = await createCodingChild(f.root, 'conflict turn', 1, base, signal())
    const two = await createCodingChild(f.root, 'conflict turn', 2, base, signal())
    await writeFile(join(one, 'README.md'), 'first version\n')
    await writeFile(join(two, 'README.md'), 'second version\n')
    const first = await finishCodingChild(one, base, signal())
    const second = await finishCodingChild(two, base, signal())
    const branch = await git(f.root, ['symbolic-ref', '--short', 'HEAD'])
    let plannedConflict: { path: string; branch?: string } | undefined
    await assert.rejects(integrateCoding(f.root, 'conflict turn', base, [first.commit, second.commit], signal(), (path, plannedBranch) => { plannedConflict = { path, branch: plannedBranch } }), error => {
      assert.match(String(error), /conflict/i)
      assert.match(String(error), /worktree|recovery/i)
      return true
    })
    assert.equal(plannedConflict?.path.includes('integration-'), true)
    assert.match(plannedConflict?.branch ?? '', /^omnis-coding-/)
    assert.equal(await git(f.root, ['rev-parse', 'HEAD']), base)
    assert.equal(await git(f.root, ['symbolic-ref', '--short', 'HEAD']), branch)
    assert.equal(await git(f.root, ['status', '--porcelain', '--untracked-files=all']), '')
  } finally { await f.cleanup() }
})

test('invalid roots, non-descendant child commits and aborted operations fail explicitly', { timeout: 60000 }, async () => {
  const f = await fixture()
  const other = await fixture()
  try {
    await assert.rejects(prepareCoding(join(f.root, 'README.md'), 'file root', signal()))
    await assert.rejects(prepareCoding(join(f.root, 'nested'), 'subdirectory root', signal()), /exact|root/i)
    const base = await prepareCoding(f.root, 'invalid commits', signal())
    await writeFile(join(other.root, 'other.txt'), 'different tree\n')
    await git(other.root, ['add', '--', 'other.txt'])
    await git(other.root, ['commit', '--no-gpg-sign', '-m', 'unrelated commit'])
    const otherCommit = await git(other.root, ['rev-parse', 'HEAD'])
    await assert.rejects(integrateCoding(f.root, 'invalid commits', base, [otherCommit], signal()), /commit|ancestor|base/i)
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(createCodingChild(f.root, 'invalid commits', 1, base, aborted.signal), /cancel/i)
  } finally {
    await f.cleanup()
    await other.cleanup()
  }
})

test('integrates six independent child worktrees without changing the pinned source', { timeout: 60000 }, async () => {
  const f = await fixture()
  try {
    const base = await prepareCoding(f.root, 'six child turn', signal())
    const children = await Promise.all(Array.from({ length: 6 }, (_, ordinal) =>
      createCodingChild(f.root, 'six child turn', ordinal, base, signal())))
    assert.equal(new Set(children).size, 6)

    for (let index = 0; index < 6; index++) {
      await writeFile(join(children[index], `child-${index}.txt`), `change from child ${index}\n`)
    }
    const results = await Promise.all(children.map(child => finishCodingChild(child, base, signal())))
    assert.equal(new Set(results.map(result => result.commit)).size, 6)

    let integrationPath = ''
    const integrated = await integrateCoding(f.root, 'six child turn', base, results.map(result => result.commit), signal(), path => { integrationPath = path })
    for (let index = 0; index < 6; index++) {
      assert.equal((await readFile(join(integrationPath, `child-${index}.txt`), 'utf8')).replace(/\r\n/g, '\n'), `change from child ${index}\n`)
    }
    assert.equal(integrated.commit, await git(integrationPath, ['rev-parse', 'HEAD']))
    assert.equal(await git(f.root, ['rev-parse', 'HEAD']), base)
    assert.equal(await git(f.root, ['status', '--porcelain', '--untracked-files=all']), '')
  } finally { await f.cleanup() }
})

test('integrates more than six independent child worktrees without changing the pinned source', { timeout: 90000 }, async () => {
  const f = await fixture()
  try {
    const base = await prepareCoding(f.root, 'eight child turn', signal())
    const children = await Promise.all(Array.from({ length: 8 }, (_, ordinal) =>
      createCodingChild(f.root, 'eight child turn', ordinal, base, signal())))
    assert.equal(new Set(children).size, 8)

    for (let index = 0; index < 8; index++) {
      await writeFile(join(children[index], `child-${index}.txt`), `change from child ${index}\n`)
    }
    const results = await Promise.all(children.map(child => finishCodingChild(child, base, signal())))
    assert.equal(new Set(results.map(result => result.commit)).size, 8)

    let integrationPath = ''
    const integrated = await integrateCoding(f.root, 'eight child turn', base, results.map(result => result.commit), signal(), path => { integrationPath = path })
    for (let index = 0; index < 8; index++) {
      assert.equal((await readFile(join(integrationPath, `child-${index}.txt`), 'utf8')).replace(/\r\n/g, '\n'), `change from child ${index}\n`)
    }
    assert.equal(integrated.commit, await git(integrationPath, ['rev-parse', 'HEAD']))
    assert.equal(await git(f.root, ['rev-parse', 'HEAD']), base)
    assert.equal(await git(f.root, ['status', '--porcelain', '--untracked-files=all']), '')
  } finally { await f.cleanup() }
})

test('integrates several no-change child results that all resolve to the pinned base', { timeout: 60000 }, async () => {
  const f = await fixture()
  try {
    const base = await prepareCoding(f.root, 'empty children turn', signal())
    const children = await Promise.all(Array.from({ length: 6 }, (_, ordinal) =>
      createCodingChild(f.root, 'empty children turn', ordinal, base, signal())))
    const results = await Promise.all(children.map(child => finishCodingChild(child, base, signal())))
    assert.deepEqual(results.map(result => result.commit), Array(6).fill(base))

    const integrated = await integrateCoding(f.root, 'empty children turn', base, results.map(result => result.commit), signal())
    assert.equal(integrated.commit, base)
    assert.match(integrated.summary, /No file changes/i)
  } finally { await f.cleanup() }
})

test('accepts repeated pinned bases alongside changed snapshots and rejects malformed or repeated changed commits before creating an integration', { timeout: 60000 }, async () => {
  const f = await fixture()
  try {
    const base = await prepareCoding(f.root, 'validate child results', signal())
    const child = await createCodingChild(f.root, 'validate child results', 6, base, signal())
    await writeFile(join(child, 'changed.txt'), 'changed snapshot\n')
    const changed = await finishCodingChild(child, base, signal())
    let planned = false
    const onPlanned = () => { planned = true }
    await assert.rejects(integrateCoding(f.root, 'validate child results', base, [], signal(), onPlanned), /one or more|commit/i)
    await assert.rejects(integrateCoding(f.root, 'validate child results', base, ['bad commit'], signal(), onPlanned), /invalid.*commit/i)
    await assert.rejects(integrateCoding(f.root, 'validate child results', base, [null as unknown as string], signal(), onPlanned), /valid.*commit/i)
    await assert.rejects(integrateCoding(f.root, 'validate child results', base, [changed.commit, changed.commit], signal(), onPlanned), /distinct/i)
    assert.equal(planned, false, 'invalid batches do not create an integration worktree')

    let integrationPath = ''
    const integrated = await integrateCoding(f.root, 'validate child results', base, [base, changed.commit, base], signal(), path => { integrationPath = path })
    assert.notEqual(integrated.commit, base)
    assert.equal((await readFile(join(integrationPath, 'changed.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'changed snapshot\n')
  } finally { await f.cleanup() }
})
