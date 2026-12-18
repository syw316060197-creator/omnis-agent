import { constants as fsConstants } from 'node:fs'
import { mkdtemp, mkdir, open, opendir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type { FileEntry } from '../shared/types.js'
import { HttpError } from './errors.js'
import { engineEnvironment, runProcess, type ProcessResult } from './process.js'

export const nonBlockingReadFlags = process.platform === 'win32' ? 'r' : fsConstants.O_RDONLY | fsConstants.O_NONBLOCK
const PROJECT_DIFF_MAX_FILES = 2000
const PROJECT_DIFF_MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024
const PROJECT_DIFF_MAX_FILE_BYTES = 2 * 1024 * 1024

export function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

export async function trustedRoot(root: string): Promise<string> {
  const expected = resolve(root)
  let canonical: string
  try { canonical = await realpath(expected) } catch { throw new HttpError(404, 'Workspace directory not found') }
  const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
  if (normalize(canonical) !== normalize(expected)) throw new HttpError(403, 'Workspace root was replaced with a symbolic link or junction')
  return canonical
}

export async function containedPath(root: string, input = ''): Promise<string> {
  if (input.includes('\0') || input.includes(':') || isAbsolute(input)) throw new HttpError(403, 'Path must be relative to the workspace')
  const base = await trustedRoot(root)
  const target = resolve(base, input)
  if (!inside(base, target)) throw new HttpError(403, 'Path leaves the workspace')
  let canonical: string
  try { canonical = await realpath(target) } catch { throw new HttpError(404, 'Path not found') }
  if (!inside(base, canonical)) throw new HttpError(403, 'Link leaves the workspace')
  return canonical
}

export async function listFiles(root: string, input = ''): Promise<{ path: string; entries: FileEntry[] }> {
  const folder = await containedPath(root, input)
  if (!(await stat(folder)).isDirectory()) throw new HttpError(400, 'Path is not a directory')
  const entries: FileEntry[] = []
  const dir = await opendir(folder)
  let scanned = 0
  for await (const entry of dir) {
    if (++scanned > 1000) break
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    if (entries.length >= 500) break
    const rel = relative(root, resolve(folder, entry.name)).replaceAll('\\', '/')
    try {
      const safe = await containedPath(root, rel), info = await stat(safe)
      if (!info.isFile() && !info.isDirectory()) continue
      entries.push({ name: entry.name, path: rel, type: info.isDirectory() ? 'directory' : 'file', sizeBytes: info.isFile() ? info.size : 0 })
    } catch (error) { if (!(error instanceof HttpError)) throw error }
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1))
  return { path: input.replaceAll('\\', '/'), entries }
}

export async function readTextFile(root: string, input: string, signal?: AbortSignal) {
  const target = await containedPath(root, input)
  // Reject special files before opening them. Opening a FIFO or device can block
  // indefinitely and would otherwise defeat the caller's cancellation deadline.
  const info = await stat(target)
  if (!info.isFile()) throw new HttpError(400, 'Path is not a regular file')
  signal?.throwIfAborted()
  const handle = await open(target, nonBlockingReadFlags)
  try {
    const opened = await handle.stat()
    const current = await containedPath(root, input), currentInfo = await stat(current)
    if (!opened.isFile() || !currentInfo.isFile() || current !== target || opened.dev !== info.dev || opened.ino !== info.ino || currentInfo.dev !== info.dev || currentInfo.ino !== info.ino) throw new HttpError(403, 'Project file was replaced during access')
    const buffer = Buffer.alloc(262145)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    signal?.throwIfAborted()
    const after = await containedPath(root, input), afterInfo = await stat(after)
    if (after !== target || afterInfo.dev !== info.dev || afterInfo.ino !== info.ino) throw new HttpError(403, 'Project file was replaced during access')
    const raw = buffer.subarray(0, Math.min(bytesRead, 262144))
    if (raw.includes(0)) throw new HttpError(415, 'Binary files cannot be displayed')
    let content: string
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(raw, { stream: bytesRead > 262144 }) } catch { throw new HttpError(415, 'File is not UTF-8 text') }
    return { path: input.replaceAll('\\', '/'), content, truncated: bytesRead > 262144 }
  } finally { await handle.close() }
}

async function boundedProjectSnapshot(root: string, input: string, maxBytes: number, signal?: AbortSignal): Promise<{ data: Buffer | null; truncated: boolean }> {
  const target = await containedPath(root, input)
  const info = await stat(target)
  if (!info.isFile()) return { data: null, truncated: false }
  if (info.size > maxBytes) return { data: null, truncated: true }
  signal?.throwIfAborted()
  const handle = await open(target, nonBlockingReadFlags)
  try {
    const opened = await handle.stat()
    const current = await containedPath(root, input), currentInfo = await stat(current)
    if (!opened.isFile() || !currentInfo.isFile() || current !== target || opened.dev !== info.dev || opened.ino !== info.ino || currentInfo.dev !== info.dev || currentInfo.ino !== info.ino) return { data: null, truncated: true }
    const buffer = Buffer.alloc(Math.min(maxBytes + 1, 2 * 1024 * 1024 + 1))
    let offset = 0
    while (offset < buffer.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    signal?.throwIfAborted()
    const after = await containedPath(root, input), afterInfo = await stat(after)
    if (after !== target || afterInfo.dev !== info.dev || afterInfo.ino !== info.ino || offset > maxBytes) return { data: null, truncated: true }
    return { data: buffer.subarray(0, offset), truncated: false }
  } finally { await handle.close() }
}

export async function gitDiff(root: string, signal?: AbortSignal, timeoutMs = 10000): Promise<{ diff: string; truncated: boolean }> {
  root = await trustedRoot(root)
  const env = { ...engineEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }
  const deadline = Date.now() + Math.min(timeoutMs, 10000)
  let remainingBytes = 524288
  const git = async (args: string[]) => {
    if (signal?.aborted) throw new Error('Execution cancelled')
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw new Error('Execution timed out')
    const result = await runProcess('git', ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', ...args], { cwd: root, signal, timeoutMs: remainingMs, maxOutputBytes: remainingBytes, env })
    remainingBytes -= Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)
    return result
  }
  const failure = (result: ProcessResult) => new HttpError(500, `Git diff failed: ${result.stderr.trim().slice(0, 1000) || `exit code ${result.code}`}`)
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color']
  try {
    const result = await git([...diffArgs, 'HEAD', '--', '.'])
    let diff = result.stdout
    if (result.code !== 0) {
      // Only a symbolic HEAD whose branch does not exist is unborn. A broken
      // index, invalid configuration, or corrupt existing HEAD remains an error.
      const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'])
      if (/^fatal: not a git repository(?: \(|:)/m.test(head.stderr)) return { diff: '', truncated: false }
      if (head.code !== 1) throw failure(result)
      const branch = await git(['symbolic-ref', '--quiet', 'HEAD'])
      if (branch.code !== 0 || !branch.stdout.trim().startsWith('refs/heads/')) throw failure(result)
      const reference = await git(['show-ref', '--verify', '--quiet', branch.stdout.trim()])
      if (reference.code !== 1) throw failure(result)
      // Without a commit, --cached uses Git's empty tree automatically. Include
      // edits made after staging as well; untracked files remain outside diff.
      const staged = await git([...diffArgs, '--cached', '--', '.'])
      if (staged.code !== 0) throw failure(staged)
      const working = await git([...diffArgs, '--', '.'])
      if (working.code !== 0) throw failure(working)
      diff = staged.stdout + working.stdout
    }
    return { diff: diff.slice(0, 262144), truncated: diff.length > 262144 }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { diff: '', truncated: false }
    if (error instanceof Error && error.message === 'Process output limit exceeded') return { diff: '', truncated: true }
    throw error
  }
}

export async function safeProjectGitDiff(root: string, signal?: AbortSignal, timeoutMs = 10000): Promise<{ diff: string; truncated: boolean }> {
  root = await trustedRoot(root)
  const deadline = Date.now() + Math.min(timeoutMs, 10000)
  const env = { ...engineEnvironment() }
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('GIT_')) delete env[key]
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  })
  const remaining = () => { if (signal?.aborted) throw new Error('Execution cancelled'); const value = deadline - Date.now(); if (value <= 0) throw new Error('Execution timed out'); return value }
  const run = (args: string[], maxOutputBytes = 1048576) => runProcess('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', ...args], { cwd: root, signal, timeoutMs: remaining(), maxOutputBytes, env })
  const listed = await run(['ls-files', '-z'], 524288)
  if (listed.code !== 0) { if (/not a git repository/i.test(listed.stderr)) return { diff: '', truncated: false }; throw new HttpError(500, `Git file listing failed: ${listed.stderr.trim().slice(0, 1000)}`) }
  const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD'], 8192)
  const paths = new Set(listed.stdout.split('\0').filter(Boolean))
  const headExists = head.code === 0
  const oldSpec = headExists ? (path: string) => `HEAD:${path}` : (path: string) => `:${path}`
  if (headExists) {
    const committed = await run(['ls-tree', '-r', '--name-only', '-z', 'HEAD'], 524288)
    if (committed.code !== 0) throw new HttpError(500, `Git file listing failed: ${committed.stderr.trim().slice(0, 1000)}`)
    for (const path of committed.stdout.split('\0').filter(Boolean)) paths.add(path)
  }
  const parent = await mkdtemp(join(tmpdir(), 'omnis-project-diff-')), emptyDir = join(parent, 'empty'), oldDir = join(parent, 'old'), newDir = join(parent, 'new')
  await mkdir(emptyDir, { recursive: true }); await mkdir(oldDir, { recursive: true }); await mkdir(newDir, { recursive: true })
  try {
    let files = 0, snapshotBytes = 0, truncated = false
    for (const path of paths) {
      remaining()
      if (++files > PROJECT_DIFF_MAX_FILES) { truncated = true; break }
      const oldPath = resolve(oldDir, path), newPath = resolve(newDir, path)
      if (!inside(oldDir, oldPath) || !inside(newDir, newPath)) throw new HttpError(403, 'Git path leaves snapshot')
      const old = await boundedGitBlob(root, oldSpec(path), PROJECT_DIFF_MAX_FILE_BYTES, remaining, env, signal)
      truncated ||= old.truncated
      if (old.data) {
        snapshotBytes += old.data.byteLength
        if (snapshotBytes > PROJECT_DIFF_MAX_SNAPSHOT_BYTES) { truncated = true; break }
        await mkdir(dirname(oldPath), { recursive: true }); await writeFile(oldPath, old.data)
      }
      try {
        const snapshot = await boundedProjectSnapshot(root, path, PROJECT_DIFF_MAX_FILE_BYTES, signal)
        truncated ||= snapshot.truncated
        if (snapshot.data) { snapshotBytes += snapshot.data.byteLength; if (snapshotBytes > PROJECT_DIFF_MAX_SNAPSHOT_BYTES) { truncated = true; break }; await mkdir(dirname(newPath), { recursive: true }); await writeFile(newPath, snapshot.data) }
      } catch (error) { if (!(error instanceof HttpError) || ![404, 403].includes(error.status)) throw error }
    }
    let diff = '', processOutputBytes = 0
    const compare = async (left: string, right: string) => {
      const remainingOutputBytes = 524288 - processOutputBytes
      if (remainingOutputBytes <= 0) return false
      let result: ProcessResult
      try {
        result = await runProcess('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', left, right], { cwd: parent, signal, timeoutMs: remaining(), maxOutputBytes: remainingOutputBytes, env })
      } catch (error) {
        if (error instanceof Error && error.message === 'Process output limit exceeded') return false
        throw error
      }
      processOutputBytes += Buffer.byteLength(result.stdout, 'utf8') + Buffer.byteLength(result.stderr, 'utf8')
      if (result.code > 1) throw new HttpError(500, `Git diff failed: ${result.stderr.trim().slice(0, 1000)}`)
      diff += result.stdout.replace(/([ab])\/(?:empty|old|new)\//g, '$1/')
      return true
    }
    if (!headExists && !(await compare('empty', 'old'))) return { diff: '', truncated: true }
    if (!(await compare('old', 'new'))) return { diff: '', truncated: true }
    if (Buffer.byteLength(diff, 'utf8') > 262144) { diff = Buffer.from(diff, 'utf8').subarray(0, 262144).toString('utf8'); truncated = true }
    return { diff, truncated }
  } finally { await rm(parent, { recursive: true, force: true }) }
}

async function boundedGitBlob(root: string, spec: string, maxBytes: number, remaining: () => number, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{ data: Buffer | null; truncated: boolean }> {
  const sizeResult = await runProcess('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', 'cat-file', '-s', spec], { cwd: root, signal, timeoutMs: remaining(), maxOutputBytes: 8192, env })
  if (sizeResult.code !== 0) return { data: null, truncated: false }
  const size = Number(sizeResult.stdout.trim())
  if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(500, 'Git returned an invalid blob size')
  if (size > maxBytes) return { data: null, truncated: true }
  const result = await runProcess('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', 'cat-file', 'blob', spec], { cwd: root, signal, timeoutMs: remaining(), maxOutputBytes: maxBytes + 1, env })
  if (result.code !== 0) return { data: null, truncated: false }
  const data = Buffer.from(result.stdout, 'utf8')
  return data.byteLength > maxBytes ? { data: null, truncated: true } : { data, truncated: false }
}
