import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const FORMAT = 'omnis-agent-data-backup'
const FORMAT_VERSION = 1
const APP_VERSION = '4.0.1'
const MAX_ENTRIES = 200_000
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024
const LOCK_NAMES = ['daemon.lock', 'daemon-recovery.lock']
const scriptPath = fileURLToPath(import.meta.url)

class BackupError extends Error {}

function fail(message) { throw new BackupError(message) }
function compareText(left, right) { return left < right ? -1 : left > right ? 1 : 0 }

function usage() {
  return [
    'Offline OmnisAgent data backup',
    '',
    '  node OmnisAgent-Data.mjs backup [--data-dir <directory>] --output <new-backup-directory>',
    '  node OmnisAgent-Data.mjs verify --backup <backup-directory>',
    '  node OmnisAgent-Data.mjs restore --backup <backup-directory> --target <new-data-directory>',
    '',
    'Backup and restore run locally. Stop OmnisAgent before backing up its data.',
  ].join('\n')
}

function parseArgs(argv) {
  const operation = argv[0]
  if (operation === '--help' || operation === '-h' || !operation) return { operation: 'help', values: {} }
  if (!['backup', 'verify', 'restore'].includes(operation)) fail('Choose backup, verify, or restore.')
  const values = Object.create(null)
  const allowed = operation === 'backup' ? new Set(['--data-dir', '--output']) : operation === 'verify' ? new Set(['--backup']) : new Set(['--backup', '--target'])
  for (let index = 1; index < argv.length; index++) {
    const flag = argv[index]
    if (!allowed.has(flag)) fail('An unsupported or duplicate option was provided.')
    if (Object.hasOwn(values, flag)) fail('An unsupported or duplicate option was provided.')
    const value = argv[++index]
    if (!value || value.startsWith('--')) fail('An option is missing its directory value.')
    values[flag] = value
  }
  if (operation === 'backup' && !values['--output']) fail('Backup requires --output.')
  if (operation === 'verify' && !values['--backup']) fail('Verify requires --backup.')
  if (operation === 'restore' && (!values['--backup'] || !values['--target'])) fail('Restore requires --backup and --target.')
  return { operation, values }
}

function defaultDataDirectory() {
  if (process.env.OMNIS_DATA_DIR) return process.env.OMNIS_DATA_DIR
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OmnisAgent')
  return join(homedir(), '.local', 'share', 'omnis-agent')
}

function isWithin(parent, child) {
  const difference = relative(parent, child)
  return difference === '' || (difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference))
}

function pathsOverlap(left, right) { return isWithin(left, right) || isWithin(right, left) }

async function existingEntry(path) {
  try { return await lstat(path) }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error }
}

// Resolve a path through its existing ancestors and reject symlink/junction ancestors.
async function canonicalPath(path) {
  let cursor = resolve(path)
  const suffix = []
  while (true) {
    const entry = await existingEntry(cursor)
    if (entry) {
      if (entry.isSymbolicLink()) fail('Linked paths are not supported for backup or restore.')
      const canonical = await realpath(cursor)
      return resolve(canonical, ...suffix.reverse())
    }
    const parent = dirname(cursor)
    if (parent === cursor) fail('The selected directory path is not available.')
    suffix.push(basename(cursor))
    cursor = parent
  }
}

async function requireDirectory(path, label) {
  const entry = await existingEntry(path)
  if (!entry) fail(`${label} directory does not exist.`)
  if (entry.isSymbolicLink()) fail('Linked paths are not supported for backup or restore.')
  if (!entry.isDirectory()) fail(`${label} must be a directory.`)
  return realpath(path)
}

async function requireParentDirectory(path) {
  const parent = dirname(path)
  const canonicalParent = await requireDirectory(parent, 'Parent')
  if (resolve(canonicalParent) !== resolve(parent)) fail('Linked paths are not supported for backup or restore.')
}

async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function walkData(root, { ownLockMarker } = {}) {
  const entries = []
  async function visit(directory, prefix = '') {
    const names = await readdir(directory)
    names.sort(compareText)
    for (const name of names) {
      const path = join(directory, name)
      const relativePath = prefix ? `${prefix}/${name}` : name
      if (!prefix && LOCK_NAMES.includes(name)) {
        if (name === 'daemon.lock' && ownLockMarker && await readFile(path, 'utf8').catch(() => '') === ownLockMarker) continue
        fail('The data directory is locked; stop OmnisAgent and inspect its lock files before backing up.')
      }
      const info = await lstat(path)
      if (info.isSymbolicLink()) fail('The data directory contains a symbolic link or junction.')
      if (info.isDirectory()) {
        entries.push({ path: relativePath, type: 'directory', size: 0 })
        await visit(path, relativePath)
      } else if (info.isFile()) {
        if (info.nlink > 1) fail('The data directory contains a hard-linked file.')
        entries.push({ path: relativePath, type: 'file', size: info.size, sha256: await sha256File(path) })
      } else {
        fail('The data directory contains an unsupported filesystem entry.')
      }
      if (entries.length > MAX_ENTRIES) fail('The data directory contains too many entries for one backup.')
    }
  }
  await visit(root)
  entries.sort((left, right) => compareText(left.path, right.path))
  return entries
}

function safeManifestPath(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\\') || value.includes(':') || value.startsWith('/')) return false
  const parts = value.split('/')
  return parts.every(part => part && part !== '.' && part !== '..' && !/[\u0000-\u001f]/.test(part))
}

function absolutePath(value) { return isAbsolute(value) || win32.isAbsolute(value) }

function validateManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('The backup manifest is invalid.')
  const required = ['format', 'formatVersion', 'createdAt', 'createdByVersion', 'entries', 'sqliteIntegrity']
  const allowed = [...required, 'sourceDataDirectory']
  if (Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) fail('The backup manifest is invalid.')
  if (value.format !== FORMAT || value.formatVersion !== FORMAT_VERSION || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) || typeof value.createdByVersion !== 'string') fail('The backup format is not supported.')
  if (value.sourceDataDirectory !== undefined && (typeof value.sourceDataDirectory !== 'string' || value.sourceDataDirectory.length > 4096 || !absolutePath(value.sourceDataDirectory) || /[\u0000-\u001f]/.test(value.sourceDataDirectory))) fail('The backup source data directory is invalid.')
  if (!Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES || !Array.isArray(value.sqliteIntegrity)) fail('The backup manifest is invalid.')
  let previous = ''
  for (const entry of value.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('The backup manifest is invalid.')
    if (!safeManifestPath(entry.path) || (previous && compareText(previous, entry.path) >= 0)) fail('The backup manifest paths are invalid.')
    previous = entry.path
    if (entry.type === 'directory') {
      if (Object.keys(entry).sort().join(',') !== 'path,size,type' || entry.size !== 0) fail('The backup manifest directory entry is invalid.')
    } else if (entry.type === 'file') {
      if (Object.keys(entry).sort().join(',') !== 'path,sha256,size,type' || !Number.isSafeInteger(entry.size) || entry.size < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) fail('The backup manifest file entry is invalid.')
    } else fail('The backup manifest entry type is invalid.')
  }
  const expectedSqlite = sqlitePaths(value.entries)
  if (value.sqliteIntegrity.length !== expectedSqlite.length || value.sqliteIntegrity.some((path, index) => path !== expectedSqlite[index])) fail('The backup manifest SQLite list is invalid.')
  return value
}

function sqlitePaths(entries) {
  return entries.filter(entry => entry.type === 'file' && /\.(?:sqlite|sqlite3|db)$/i.test(entry.path)).map(entry => entry.path).sort(compareText)
}

async function checkSQLite(dataRoot, entries) {
  const databases = sqlitePaths(entries)
  const files = new Set(entries.filter(entry => entry.type === 'file').map(entry => entry.path))
  for (const path of databases) {
    let database
    let inspectionRoot
    try {
      inspectionRoot = await mkdtemp(join(tmpdir(), 'omnis-sqlite-check-'))
      const inspectionDatabase = join(inspectionRoot, ...path.split('/'))
      await mkdir(dirname(inspectionDatabase), { recursive: true })
      await copyFile(join(dataRoot, ...path.split('/')), inspectionDatabase)
      for (const suffix of ['-wal', '-shm', '-journal']) {
        const sidecar = `${path}${suffix}`
        if (files.has(sidecar)) await copyFile(join(dataRoot, ...sidecar.split('/')), `${inspectionDatabase}${suffix}`)
      }
      // A read-only SQLite connection can create shared-memory sidecars when
      // opening a WAL database. Inspect a disposable copy so checks never add
      // files to the source, backup, or restored payload.
      database = new DatabaseSync(inspectionDatabase, { readOnly: true })
      const result = database.prepare('PRAGMA integrity_check').all()
      if (result.length !== 1 || result[0]?.integrity_check !== 'ok') fail('A SQLite database failed its integrity check.')
    } catch (error) {
      if (error instanceof BackupError) throw error
      fail('A SQLite database could not be opened or failed its integrity check.')
    } finally {
      try { database?.close() } catch { /* SQLite already reported the failure. */ }
      if (inspectionRoot) await rm(inspectionRoot, { recursive: true, force: true })
    }
  }
  return databases
}

function sameEntries(expected, actual) {
  return expected.length === actual.length && expected.every((entry, index) => {
    const candidate = actual[index]
    return candidate && entry.path === candidate.path && entry.type === candidate.type && entry.size === candidate.size && (entry.type === 'directory' || entry.sha256 === candidate.sha256)
  })
}

async function copyDataTree(sourceRoot, targetRoot, entries) {
  await mkdir(targetRoot, { mode: 0o700 })
  for (const entry of entries) {
    const source = join(sourceRoot, ...entry.path.split('/'))
    const destination = join(targetRoot, ...entry.path.split('/'))
    if (entry.type === 'directory') {
      await mkdir(destination, { mode: 0o700 })
      continue
    }
    const sourceInfo = await lstat(source)
    if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink() || sourceInfo.nlink > 1 || sourceInfo.size !== entry.size) fail('A data file changed during backup or restore.')
    await copyFile(source, destination)
    await chmod(destination, 0o600)
  }
}

async function claimDataLock(dataRoot) {
  const recoveryPath = join(dataRoot, 'daemon-recovery.lock')
  if (await existingEntry(recoveryPath)) fail('The data directory has a recovery lock; inspect it before backing up.')
  const path = join(dataRoot, 'daemon.lock')
  const marker = JSON.stringify({ pid: process.pid, nonce: randomUUID() })
  try { await writeFile(path, marker, { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if (error?.code === 'EEXIST') fail('The data directory is locked by a running or unverified daemon.')
    throw error
  }
  return async () => {
    if (await readFile(path, 'utf8').catch(() => '') !== marker) return
    try { await unlink(path) }
    catch (error) { if (error?.code !== 'ENOENT') fail('Could not release the temporary backup lock.') }
  }
}

async function backupData(dataDirectory, outputDirectory) {
  const source = await canonicalPath(dataDirectory)
  await requireDirectory(source, 'Data')
  const destination = await canonicalPath(outputDirectory)
  if (pathsOverlap(source, destination)) fail('Backup output and source directories must not overlap.')
  await requireParentDirectory(destination)
  if (await existingEntry(destination)) fail('Backup output must be a new directory.')

  const releaseLock = await claimDataLock(source)
  let staging
  let published = false
  try {
    const sourceEntries = await walkData(source, { ownLockMarker: await readFile(join(source, 'daemon.lock'), 'utf8') })
    staging = await mkdtemp(join(dirname(destination), '.omnis-backup-'))
    const stagedData = join(staging, 'data')
    await copyDataTree(source, stagedData, sourceEntries)
    const copiedEntries = await walkData(stagedData)
    if (!sameEntries(sourceEntries, copiedEntries)) fail('The data directory changed during backup; no snapshot was published.')
    const sqliteIntegrity = await checkSQLite(stagedData, copiedEntries)
    const manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      createdByVersion: APP_VERSION,
      sourceDataDirectory: source,
      entries: copiedEntries,
      sqliteIntegrity,
    }
    await writeFile(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    if (await existingEntry(destination)) fail('Backup output must be a new directory.')
    await rename(staging, destination)
    published = true
    return summary('backup', copiedEntries, sqliteIntegrity.length)
  } finally {
    if (staging && !published) await rm(staging, { recursive: true, force: true })
    await releaseLock()
  }
}

async function readManifest(backupRoot) {
  const roots = (await readdir(backupRoot)).sort(compareText)
  if (roots.length !== 2 || roots[0] !== 'data' || roots[1] !== 'manifest.json') fail('The backup directory contains unexpected files.')
  const manifestPath = join(backupRoot, 'manifest.json')
  const manifestInfo = await lstat(manifestPath)
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > MAX_MANIFEST_BYTES) fail('The backup manifest is invalid.')
  let manifest
  try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')) }
  catch { fail('The backup manifest is unreadable.') }
  return validateManifest(manifest)
}

async function verifyBackup(backupDirectory) {
  const backupRoot = await canonicalPath(backupDirectory)
  await requireDirectory(backupRoot, 'Backup')
  const manifest = await readManifest(backupRoot)
  const dataRoot = join(backupRoot, 'data')
  await requireDirectory(dataRoot, 'Backup data')
  const actualEntries = await walkData(dataRoot)
  if (!sameEntries(manifest.entries, actualEntries)) fail('The backup payload does not match its manifest checksums.')
  const checkedSqlite = await checkSQLite(dataRoot, actualEntries)
  if (checkedSqlite.length !== manifest.sqliteIntegrity.length || checkedSqlite.some((path, index) => path !== manifest.sqliteIntegrity[index])) fail('The backup SQLite integrity list does not match its payload.')
  return { backupRoot, manifest, entries: actualEntries, bytes: actualEntries.reduce((total, entry) => total + (entry.type === 'file' ? entry.size : 0), 0), sqliteCount: checkedSqlite.length }
}

async function restoreData(backupDirectory, targetDirectory) {
  const backupRoot = await canonicalPath(backupDirectory)
  const destination = await canonicalPath(targetDirectory)
  if (pathsOverlap(backupRoot, destination)) fail('Restore target and backup directories must not overlap.')
  await requireParentDirectory(destination)
  if (await existingEntry(destination)) fail('Restore target must be a new directory; existing data was left untouched.')
  const source = await verifyBackup(backupRoot)
  let staging
  try {
    staging = await mkdtemp(join(dirname(destination), '.omnis-restore-'))
    const stagedData = join(staging, 'data')
    await copyDataTree(join(backupRoot, 'data'), stagedData, source.entries)
    const restoredEntries = await walkData(stagedData)
    if (!sameEntries(source.entries, restoredEntries)) fail('The backup changed during restore; no data was published.')
    if (source.manifest.sourceDataDirectory) rebaseManagedPaths(stagedData, source.manifest.sourceDataDirectory, destination, restoredEntries)
    const finalEntries = await walkData(stagedData)
    const checkedSqlite = await checkSQLite(stagedData, finalEntries)
    if (checkedSqlite.length !== source.sqliteCount) fail('A restored SQLite database failed its integrity check.')
    if (await existingEntry(destination)) fail('Restore target must be a new directory; existing data was left untouched.')
    await rename(stagedData, destination)
    return summary('restore', finalEntries, checkedSqlite.length)
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true })
  }
}

function relativeToSource(sourceRoot, path) {
  const pathApi = win32.isAbsolute(sourceRoot) ? win32 : posix
  if (typeof path !== 'string' || !pathApi.isAbsolute(path)) return null
  const difference = pathApi.relative(pathApi.normalize(sourceRoot), pathApi.normalize(path))
  if (!difference || difference === '..' || difference.startsWith(`..${pathApi.sep}`) || isAbsolute(difference) || win32.isAbsolute(difference)) return null
  return difference.split(/[\\/]+/)
}

function rebasedManagedWorkspace(path, sourceRoot, targetRoot, copiedPaths) {
  const parts = relativeToSource(sourceRoot, path)
  if (!parts || parts.length !== 2 || parts[0] !== 'workspaces' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parts[1]) || !copiedPaths.has(parts.join('/'))) return null
  return resolve(targetRoot, 'workspaces', parts[1])
}

function rebasedManagedAsset(path, asset, sourceRoot, targetRoot, copiedPaths) {
  const parts = relativeToSource(sourceRoot, path)
  if (!parts || parts.length !== 2 || parts[0] !== (asset.status === 'trashed' ? 'trash' : 'vault') || typeof asset.id !== 'string' || parts[1] !== `${asset.id}.md` || !copiedPaths.has(parts.join('/'))) return null
  return resolve(targetRoot, parts[0], parts[1])
}

function rebaseManagedPaths(dataRoot, sourceRoot, targetRoot, entries) {
  if (!entries.some(entry => entry.path === 'state.sqlite' && entry.type === 'file')) return
  const databasePath = join(dataRoot, 'state.sqlite')
  const directories = new Set(entries.filter(entry => entry.type === 'directory').map(entry => entry.path))
  const files = new Set(entries.filter(entry => entry.type === 'file').map(entry => entry.path))
  let database
  try {
    database = new DatabaseSync(databasePath)
    const tables = new Set(database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
    if (!tables.has('workspaces') || !tables.has('assets')) return
    database.exec('BEGIN IMMEDIATE')
    const updateWorkspace = database.prepare('UPDATE workspaces SET data=? WHERE id=?')
    for (const row of database.prepare('SELECT id,data FROM workspaces').all()) {
      let workspace
      try { workspace = JSON.parse(row.data) } catch { continue }
      if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)) continue
      const path = rebasedManagedWorkspace(workspace.path, sourceRoot, targetRoot, directories)
      if (path) updateWorkspace.run(JSON.stringify({ ...workspace, path }), row.id)
    }
    const updateAsset = database.prepare('UPDATE assets SET data=? WHERE id=?')
    for (const row of database.prepare('SELECT id,data FROM assets').all()) {
      let asset
      try { asset = JSON.parse(row.data) } catch { continue }
      if (!asset || typeof asset !== 'object' || Array.isArray(asset)) continue
      const path = rebasedManagedAsset(asset.path, asset, sourceRoot, targetRoot, files)
      if (path) updateAsset.run(JSON.stringify({ ...asset, path }), row.id)
    }
    database.exec('COMMIT')
  } catch (error) {
    try { database?.exec('ROLLBACK') } catch { /* No open transaction remains. */ }
    if (error instanceof BackupError) throw error
    fail('A restored SQLite database could not rebase managed paths.')
  } finally {
    try { database?.close() } catch { /* Preserve the restore error. */ }
  }
}

function summary(operation, entries, sqliteDatabases, knownBytes) {
  return {
    operation,
    verified: true,
    entries: entries.length,
    bytes: knownBytes ?? entries.reduce((total, entry) => total + (entry.type === 'file' ? entry.size : 0), 0),
    sqliteDatabases,
  }
}

async function main(argv) {
  const { operation, values } = parseArgs(argv)
  if (operation === 'help') { console.log(usage()); return }
  let result
  if (operation === 'backup') result = await backupData(values['--data-dir'] || defaultDataDirectory(), values['--output'])
  else if (operation === 'verify') {
    const backup = await verifyBackup(values['--backup'])
    result = summary('verify', backup.entries, backup.sqliteCount, backup.bytes)
  } else result = await restoreData(values['--backup'], values['--target'])
  console.log(JSON.stringify(result))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof BackupError ? error.message : 'The operation failed safely. Check the selected directories and permissions.')
    process.exitCode = 1
  })
}
