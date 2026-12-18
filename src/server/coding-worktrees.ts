import { createHash, randomBytes } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { engineEnvironment, runProcess } from './process.js'

const GIT_TIMEOUT_MS = 20000
const GIT_OUTPUT_BYTES = 256 * 1024
const SUMMARY_BYTES = 1200
const DISABLED_HOOKS_PATH = join(tmpdir(), `omnis-agent-hooks-disabled-${randomBytes(12).toString('hex')}`)

interface PreparedSession {
  root: string
  turnId: string
  base: string
  branch: string
}

interface WorktreeRecord {
  base: string
  kind: 'child' | 'integration'
}

const sessions = new Map<string, PreparedSession>()
const worktrees = new Map<string, WorktreeRecord>()
const repositoryLocks = new Map<string, Promise<void>>()

function normalizePath(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
}

function sessionKey(root: string, turnId: string): string { return `${normalizePath(root)}\0${turnId}` }
function hash(value: string): string { return createHash('sha256').update(value).digest('hex') }
function safeSlug(value: string): string { return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36) || 'turn' }
function validTurnId(turnId: string): void {
  if (!turnId.trim() || turnId.length > 256 || turnId.includes('\0')) throw new Error('Invalid coding turn identifier')
}
function validBase(base: string): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(base)) throw new Error('Invalid pinned base commit')
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env = engineEnvironment()
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG(?:_|$)|CONFIG_COUNT$|CONFIG_PARAMETERS$)/i.test(key)) delete env[key]
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  return env
}

async function runGit(root: string, args: string[], options: { allowCodes?: number[]; maxOutputBytes?: number; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  const result = await runProcess('git', ['--no-pager', '-c', `core.hooksPath=${DISABLED_HOOKS_PATH}`, '-c', 'core.fsmonitor=false', ...args], {
    cwd: root,
    env: gitEnvironment(),
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    maxOutputBytes: options.maxOutputBytes ?? GIT_OUTPUT_BYTES,
  })
  if (!(options.allowCodes ?? [0]).includes(result.code)) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 1800)
    throw new Error(`Git ${args[0] ?? 'command'} failed${detail ? `: ${detail}` : ` (exit ${result.code})`}`)
  }
  return result
}

async function canonicalRoot(input: string, signal?: AbortSignal): Promise<string> {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Project root is required')
  const requested = await realpath(resolve(input))
  if (!(await stat(requested)).isDirectory()) throw new Error('Project root must be a directory')
  const top = (await runGit(requested, ['rev-parse', '--show-toplevel'], { maxOutputBytes: 8192, signal })).stdout.trim()
  if (!top) throw new Error('Project root is not a Git worktree')
  const canonicalTop = await realpath(top)
  if (normalizePath(canonicalTop) !== normalizePath(requested)) throw new Error('Coding requires the exact Git project root, not a subdirectory')
  return canonicalTop
}

async function head(root: string, signal?: AbortSignal): Promise<string> {
  return (await runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'], { maxOutputBytes: 8192, signal })).stdout.trim().toLowerCase()
}

async function sourceBranch(root: string, signal?: AbortSignal): Promise<string> {
  const result = await runGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowCodes: [0, 1], maxOutputBytes: 8192, signal })
  return result.code === 0 ? result.stdout.trim() : ''
}

async function ensureClean(root: string, signal?: AbortSignal): Promise<void> {
  const result = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], { maxOutputBytes: 256 * 1024, signal })
  if (result.stdout.length) throw new Error('Coding requires a clean source worktree (tracked, staged, or non-ignored untracked changes were found)')
}

async function prepared(rootInput: string, turnId: string, base: string, signal: AbortSignal): Promise<PreparedSession> {
  validTurnId(turnId)
  validBase(base)
  if (signal.aborted) throw new Error('Execution cancelled')
  const root = await canonicalRoot(rootInput, signal)
  const session = sessions.get(sessionKey(root, turnId))
  if (!session || session.base !== base.toLowerCase()) throw new Error('Coding turn was not prepared for this pinned base')
  await ensureClean(root, signal)
  const currentHead = await head(root, signal)
  if (currentHead !== session.base || currentHead !== base.toLowerCase()) throw new Error('The pinned source base has moved; prepare coding again from a clean project root')
  if (await sourceBranch(root, signal) !== session.branch) throw new Error('The source checkout branch changed after coding preparation')
  return session
}

async function turnDirectory(session: PreparedSession): Promise<string> {
  const idHash = hash(session.turnId).slice(0, 12)
  const rootHash = hash(normalizePath(session.root)).slice(0, 16)
  const suffix = `${safeSlug(session.turnId)}-${idHash}`
  const primary = join(await realpath(tmpdir()), 'omnis-agent-coding', rootHash, suffix)
  if (!isWithin(session.root, primary)) return primary
  const sibling = join(dirname(session.root), `.omnis-agent-coding-${rootHash}`, suffix)
  if (!isWithin(session.root, sibling)) return sibling
  throw new Error('Cannot create isolated coding worktree outside the source project root')
}

function rememberWorktree(path: string, record: WorktreeRecord): void { worktrees.set(normalizePath(path), record) }

async function withRepositoryLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const key = normalizePath(root)
  const predecessor = repositoryLocks.get(key) ?? Promise.resolve()
  let unlock!: () => void
  const gate = new Promise<void>(resolve => { unlock = resolve })
  const tail = predecessor.then(() => gate)
  repositoryLocks.set(key, tail)
  await predecessor
  try { return await operation() }
  finally {
    unlock()
    if (repositoryLocks.get(key) === tail) repositoryLocks.delete(key)
  }
}

async function isAncestor(root: string, ancestor: string, descendant: string, signal?: AbortSignal): Promise<boolean> {
  const result = await runGit(root, ['merge-base', '--is-ancestor', ancestor, descendant], { allowCodes: [0, 1], maxOutputBytes: 8192, signal })
  return result.code === 0
}

async function verifyCommit(root: string, base: string, commit: string, signal?: AbortSignal): Promise<string> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) throw new Error('Invalid child commit identifier')
  const normalized = commit.toLowerCase()
  let object: { stdout: string; stderr: string; code: number }
  try { object = await runGit(root, ['rev-parse', '--verify', `${normalized}^{commit}`], { maxOutputBytes: 8192, signal }) }
  catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`Child commit ${normalized} is not available in the project repository`)
  }
  if (object.stdout.trim().toLowerCase() !== normalized) throw new Error('Child commit could not be resolved exactly')
  if (!(await isAncestor(root, base, normalized, signal))) throw new Error(`Child commit ${normalized} is not descended from the pinned base`)
  return normalized
}

async function shortStat(root: string, base: string, commit: string, signal?: AbortSignal): Promise<string> {
  const statText = (await runGit(root, ['diff', '--shortstat', '--no-ext-diff', '--no-textconv', '--no-color', base, commit], { maxOutputBytes: 8192, signal })).stdout.trim()
  return statText || 'No file changes'
}

function boundedSummary(text: string): string {
  return text.length <= SUMMARY_BYTES ? text : `${text.slice(0, SUMMARY_BYTES - 1)}…`
}

/** Read the immutable result recorded by the scheduler, even after a branch moves. */
export async function codingResultDiff(rootInput: string, base: string, commit: string): Promise<string> {
  validBase(base)
  const root = await canonicalRoot(rootInput)
  await verifyCommit(root, base, commit)
  return (await runGit(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', base, commit, '--'], { maxOutputBytes: 512 * 1024 })).stdout
}

/** Validate and pin a clean project root for one coding turn. */
export async function prepareCoding(rootInput: string, turnId: string, signal: AbortSignal): Promise<string> {
  validTurnId(turnId)
  if (signal.aborted) throw new Error('Execution cancelled')
  const root = await canonicalRoot(rootInput, signal)
  await ensureClean(root, signal)
  const base = await head(root, signal)
  if (!base) throw new Error('Coding requires a Git project with a commit at HEAD')
  const key = sessionKey(root, turnId)
  const prior = sessions.get(key)
  const branch = await sourceBranch(root, signal)
  if (prior && (prior.base !== base || prior.branch !== branch)) throw new Error('Coding turn was already pinned to a different source state')
  sessions.set(key, prior ?? { root, turnId, base, branch })
  return base
}

/** Create a retained detached worktree outside the source project. */
export async function createCodingChild(rootInput: string, turnId: string, ordinal: number, base: string, signal: AbortSignal, onPlanned?: (path: string, branch?: string) => void): Promise<string> {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw new Error('Coding child ordinal must be a nonnegative integer')
  const session = await prepared(rootInput, turnId, base, signal)
  const parent = await turnDirectory(session)
  const path = join(parent, `child-${ordinal}-${randomBytes(6).toString('hex')}`)
  await mkdir(dirname(path), { recursive: true })
  try {
    await withRepositoryLock(session.root, async () => {
      signal.throwIfAborted()
      onPlanned?.(path)
      await runGit(session.root, ['worktree', 'add', '--detach', path, session.base], { maxOutputBytes: 16384, signal })
    })
  }
  catch (error) { throw new Error(`${error instanceof Error ? error.message : String(error)}. Child worktree path for recovery: ${path}`) }
  rememberWorktree(path, { base: session.base, kind: 'child' })
  if ((await head(path, signal)) !== session.base) throw new Error(`Created child worktree did not land at pinned base; recovery path: ${path}`)
  return path
}

/** Commit all child edits, preserving engine commits and non-ignored new files. */
export async function finishCodingChild(pathInput: string, base: string, signal: AbortSignal): Promise<{ commit: string; summary: string }> {
  validBase(base)
  if (signal.aborted) throw new Error('Execution cancelled')
  const record = worktrees.get(normalizePath(pathInput))
  if (!record || record.kind !== 'child') throw new Error('Unknown coding child worktree; only a worktree created for this process can be finalized')
  if (record.base !== base.toLowerCase()) throw new Error('Coding child base does not match its pinned base')
  const path = await realpath(resolve(pathInput))
  const pathTop = await realpath((await runGit(path, ['rev-parse', '--show-toplevel'], { maxOutputBytes: 8192, signal })).stdout.trim())
  if (normalizePath(pathTop) !== normalizePath(path)) throw new Error('Coding child path is not its exact Git worktree root')
  const current = await head(path, signal)
  if (!(await isAncestor(path, record.base, current, signal))) throw new Error('Coding child HEAD is no longer descended from its pinned base')
  const status = await runGit(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], { maxOutputBytes: 256 * 1024, signal })
  if (status.stdout.length) {
    await runGit(path, ['add', '-A', '--', '.'], { maxOutputBytes: 16384, signal })
    const staged = await runGit(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], { maxOutputBytes: 256 * 1024, signal })
    if (staged.stdout.length) {
      await runGit(path, ['-c', 'user.name=OmnisAgent', '-c', 'user.email=omnis-agent@localhost', '-c', 'commit.gpgsign=false', 'commit', '--no-gpg-sign', '-m', 'OmnisAgent coding snapshot'], { maxOutputBytes: 16384, signal })
    }
  }
  const commit = await head(path, signal)
  if (!(await isAncestor(path, record.base, commit, signal))) throw new Error('Final coding snapshot is not descended from its pinned base')
  return { commit, summary: boundedSummary(await shortStat(path, record.base, commit, signal)) }
}

/** Merge child snapshots on a retained branch worktree from the pinned base. */
export async function integrateCoding(rootInput: string, turnId: string, base: string, commits: string[], signal: AbortSignal, onPlanned?: (path: string, branch?: string) => void): Promise<{ branch: string; commit: string; summary: string }> {
  const session = await prepared(rootInput, turnId, base, signal)
  if (!Array.isArray(commits) || commits.length < 1 || commits.some(candidate => typeof candidate !== 'string')) throw new Error('Integration requires one or more valid child commits')
  const validated: string[] = []
  for (const candidate of commits) {
    const commit = await verifyCommit(session.root, session.base, candidate, signal)
    if (commit !== session.base && validated.includes(commit)) throw new Error('Integration commits must be distinct')
    validated.push(commit)
  }

  const branch = `omnis-coding-${safeSlug(turnId)}-${randomBytes(4).toString('hex')}`
  await runGit(session.root, ['check-ref-format', '--branch', branch], { maxOutputBytes: 8192, signal })
  const path = join(await turnDirectory(session), `integration-${randomBytes(6).toString('hex')}`)
  await mkdir(dirname(path), { recursive: true })
  try {
    await withRepositoryLock(session.root, async () => {
      signal.throwIfAborted()
      onPlanned?.(path, branch)
      await runGit(session.root, ['worktree', 'add', '-b', branch, path, session.base], { maxOutputBytes: 16384, signal })
    })
  }
  catch (error) { throw new Error(`${error instanceof Error ? error.message : String(error)}. Integration recovery path: ${path}; branch: ${branch}`) }
  rememberWorktree(path, { base: session.base, kind: 'integration' })

  try {
    for (const commit of validated) {
      if (commit === session.base) continue
      const merge = await runGit(path, ['-c', 'user.name=OmnisAgent', '-c', 'user.email=omnis-agent@localhost', '-c', 'commit.gpgsign=false', 'merge', '--no-edit', '--no-ff', '--no-gpg-sign', commit], { allowCodes: [0, 1], maxOutputBytes: GIT_OUTPUT_BYTES, signal })
      if (merge.code !== 0) {
        const conflicts = await runGit(path, ['diff', '--name-only', '--diff-filter=U', '-z'], { allowCodes: [0, 1], maxOutputBytes: 16384, signal })
        const names = conflicts.stdout.split('\0').filter(Boolean).slice(0, 20).join(', ')
        const detail = (merge.stderr || merge.stdout).trim().slice(0, 1000)
        throw new Error(`Child integration failed${names ? ` with conflicts in ${names}` : ''}${detail ? `: ${detail}` : ''}`)
      }
    }

    const finalCommit = await head(path, signal)
    const check = await runGit(path, ['diff', '--check', '--no-ext-diff', '--no-textconv', '--no-color', session.base, finalCommit], { allowCodes: [0, 2], maxOutputBytes: 65536, signal })
    if (check.code !== 0 || check.stdout.trim() || check.stderr.trim()) throw new Error(`Integrated changes failed git diff --check: ${(check.stdout || check.stderr).trim().slice(0, 1200)}`)
    const diff = await runGit(path, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', session.base, finalCommit], { maxOutputBytes: GIT_OUTPUT_BYTES, signal })
    if (/^\+(?:<{7}(?: |$)|={7}$|>{7}(?: |$))/m.test(diff.stdout)) throw new Error('Integrated changes contain conflict markers')
    const summary = `${await shortStat(path, session.base, finalCommit, signal)}; branch ${branch}; recovery worktree: ${path}`
    return { branch, commit: finalCommit, summary: boundedSummary(summary) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/recovery worktree:/i.test(message)) throw error
    throw new Error(`${message}. Recovery worktree: ${path}; branch: ${branch}`)
  }
}
