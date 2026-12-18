import { createHash } from 'node:crypto'
import { lstat, open, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Asset, Message, Turn } from '../shared/types.js'
import type { CollectedFileAsset, HashedDocumentAsset } from '../shared/collected-files.js'
import { HttpError } from './errors.js'
import { containedPath, inside, nonBlockingReadFlags, trustedRoot } from './files.js'
import type { Repository } from './repository.js'

export const OUTPUT_FILE_MAX_BYTES = 20 * 1024 * 1024
const OUTPUT_TURN_MAX_BYTES = 64 * 1024 * 1024
const formats: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.tsv': 'text/tab-separated-values; charset=utf-8', '.json': 'application/json',
  '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
}
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const normalize = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
const captures = new Map<string, Promise<Asset | null>>()

export function isCollectedFile(asset: Asset): asset is CollectedFileAsset {
  return 'outputFile' in asset
}

/** Resolve a service-owned basename only; no client supplied suffix or path is trusted. */
export function managedAssetBasename(asset: Asset): string {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(asset.id)) throw new HttpError(403, 'Invalid managed asset identity')
  if (!isCollectedFile(asset)) return `${asset.id}.md`
  const output = asset.outputFile
  if (!output || typeof output !== 'object' || !Object.hasOwn(formats, output.extension) || !/^[a-f0-9]{64}$/.test(output.sha256)) throw new HttpError(403, 'Invalid collected file metadata')
  return `${asset.id}${output.extension}`
}

export async function ownedArtifactPath(dataDir: string, asset: Asset): Promise<string> {
  const root = await trustedRoot(dataDir), folder = await trustedRoot(join(root, asset.status === 'trashed' ? 'trash' : 'vault'))
  const name = managedAssetBasename(asset), expected = join(folder, name)
  if (normalize(resolve(asset.path)) !== normalize(expected)) throw new HttpError(403, 'Asset path is not a managed file')
  const info = await lstat(expected)
  if (!info.isFile() || info.isSymbolicLink()) throw new HttpError(403, 'Asset is not a managed regular file')
  const safe = await containedPath(folder, name)
  if (normalize(safe) !== normalize(expected)) throw new HttpError(403, 'Asset was replaced by a link')
  return safe
}

async function readStable(folder: string, name: string, limit: number): Promise<Buffer> {
  const expected = resolve(folder, name), safe = await containedPath(folder, name)
  if (normalize(expected) !== normalize(safe) || (await lstat(expected)).isSymbolicLink()) throw new HttpError(403, 'File is a symbolic link')
  const info = await stat(safe)
  if (!info.isFile()) throw new HttpError(403, 'File is not regular')
  if (info.size > limit) throw new HttpError(413, 'File exceeds the collection limit')
  const handle = await open(safe, nonBlockingReadFlags)
  try {
    const opened = await handle.stat(), current = await stat(await containedPath(folder, name))
    if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev || current.ino !== info.ino || current.dev !== info.dev) throw new HttpError(403, 'File was replaced during access')
    const bytes = Buffer.alloc(Math.min(info.size + 1, limit + 1))
    let offset = 0
    while (offset < bytes.length) { const read = await handle.read(bytes, offset, bytes.length - offset, offset); if (!read.bytesRead) break; offset += read.bytesRead }
    const after = await handle.stat(), currentPath = await containedPath(folder, name), afterPath = await stat(currentPath)
    if (offset > limit) throw new HttpError(413, 'File exceeds the collection limit')
    if (currentPath !== safe || after.ino !== info.ino || after.dev !== info.dev || afterPath.ino !== info.ino || afterPath.dev !== info.dev || after.size !== info.size || offset !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new HttpError(409, 'File changed during access')
    return bytes.subarray(0, offset)
  } finally { await handle.close() }
}

/** Bounded, integrity-checked download. Legacy Markdown exports use the same path checks. */
export async function readManagedAsset(dataDir: string, asset: Asset): Promise<{ bytes: Buffer; contentType: string }> {
  if (asset.status !== 'available') throw new HttpError(410, 'Asset is in trash; restore it before reading')
  const filename = await ownedArtifactPath(dataDir, asset)
  const bytes = await readStable(dirname(filename), basename(filename), OUTPUT_FILE_MAX_BYTES)
  if (isCollectedFile(asset) && (bytes.length !== asset.sizeBytes || digest(bytes) !== asset.outputFile.sha256)) throw new HttpError(409, 'Collected file no longer matches the delivered version')
  if ('contentSha256' in asset && (bytes.length !== asset.sizeBytes || digest(bytes) !== (asset as HashedDocumentAsset).contentSha256)) throw new HttpError(409, 'Document no longer matches its saved version')
  return { bytes, contentType: isCollectedFile(asset) ? formats[asset.outputFile.extension]! : formats['.md']! }
}

/** Trash and restore preserve both the identity and content of each fixed version. */
export async function moveManagedAsset(repository: Repository, dataDir: string, asset: Asset, status: Asset['status']): Promise<Asset> {
  const current = repository.getAsset(asset.id)
  if (current.status === status) return current
  const source = await ownedArtifactPath(dataDir, current), root = await trustedRoot(dataDir), folder = await trustedRoot(join(root, status === 'trashed' ? 'trash' : 'vault'))
  const destination = join(folder, managedAssetBasename(current))
  try { await lstat(destination); throw new HttpError(409, 'Asset destination already exists') } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
  await rename(source, destination)
  try { return repository.saveAsset({ ...current, path: destination, status }) }
  catch (error) { await rename(destination, source); throw error }
}

async function capture(repository: Repository, dataDir: string, turn: Turn, message: Message | undefined, root: string, name: string, budget: number): Promise<Asset | null> {
  const id = `file-${digest(`${repository.session(turn.sessionId).workspaceId}\0${turn.id}\0${normalize(name)}`).slice(0, 48)}`
  try { return repository.getAsset(id) } catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e }
  const extension = extname(name).toLowerCase()
  if (!Object.hasOwn(formats, extension)) return null
  const bytes = await readStable(root, name, Math.min(OUTPUT_FILE_MAX_BYTES, budget))
  if (!bytes.length) return null
  const vault = await trustedRoot(join(await trustedRoot(dataDir), 'vault')), filename = join(vault, `${id}${extension}`)
  const handle = await open(filename, 'wx', 0o600)
  let saved = false
  try {
    await handle.writeFile(bytes); await handle.sync()
    const opened = await handle.stat(), currentVault = await trustedRoot(join(dataDir, 'vault')), current = await stat(join(currentVault, `${id}${extension}`))
    if (currentVault !== vault || current.ino !== opened.ino || current.dev !== opened.dev) throw new HttpError(403, 'Managed output directory changed during capture')
    const session = repository.session(turn.sessionId)
    const asset: CollectedFileAsset = { id, workspaceId: session.workspaceId, sessionId: session.id, name: basename(name), path: filename, kind: 'artifact', sizeBytes: bytes.length, status: 'available', createdAt: new Date().toISOString(), ...(message ? { sourceMessageId: message.id } : {}), outputFile: { turnId: turn.id, relativePath: name.replaceAll('\\', '/'), extension, sha256: digest(bytes) } }
    repository.saveAsset(asset); saved = true; return asset
  } finally {
    await handle.close()
    if (!saved && await trustedRoot(join(dataDir, 'vault')).catch(() => null) === vault) await unlink(filename).catch(() => {})
  }
}

/** Reads only successful parent-turn file events; never scans the project for guesses. */
export async function collectOutputFiles(repository: Repository, dataDir: string, turn: Turn, message?: Message): Promise<Asset[]> {
  if (turn.status !== 'completed' || turn.collaborationOutcome === 'partial' || !turn.outputFiles?.length) return []
  const session = repository.session(turn.sessionId), root = await trustedRoot(repository.workspace(session.workspaceId).path)
  const collected: Asset[] = []
  let remaining = OUTPUT_TURN_MAX_BYTES
  for (const path of [...new Set(turn.outputFiles)].slice(0, 64)) {
    if (typeof path !== 'string' || !path || path.includes('\0') || /[\x00-\x1f]/.test(path)) continue
    const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path)
    if (!inside(root, absolute)) continue
    const name = relative(root, absolute), parts = name.split(/[\\/]/)
    if (!name || parts.some(part => part.startsWith('.') || ['node_modules', 'vault', 'trash'].includes(part.toLowerCase())) || name.includes(':')) continue
    const key = `${dataDir}\0${turn.id}\0${normalize(name)}`
    let running = captures.get(key)
    if (!running) { running = capture(repository, dataDir, turn, message, root, name, remaining); captures.set(key, running) }
    try {
      const asset = await running
      if (asset) { collected.push(asset); remaining -= asset.sizeBytes }
    } catch (error) {
      // One missing or unsafe delivery never discards the other valid outputs.
      if (!(error instanceof HttpError) && !['ENOENT', 'EEXIST', 'EACCES', 'EPERM', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    } finally { if (captures.get(key) === running) captures.delete(key) }
    if (remaining <= 0) break
  }
  return collected
}
