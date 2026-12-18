import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { copyCapabilityRuntime } from './package-runtime.mjs'
import { desktopDataLaunchers } from './data-backup-launchers.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const releaseRoot = join(root, 'release')
const require = createRequire(import.meta.url)

function inside(parent, path) {
  const difference = relative(parent, resolve(path))
  return difference !== '' && difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference)
}

export async function assertReplaceablePackageDirectory(releaseDirectory, destination) {
  if (!inside(releaseDirectory, destination)) throw new Error('Package output escaped the release directory')
  let existing
  try { existing = await lstat(destination) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('Refusing to replace a non-package output path')
  try {
    const marker = JSON.parse(await readFile(join(destination, '.omnis-package.json'), 'utf8'))
    if (marker.package !== 'omnis-agent' || marker.output !== destination) throw new Error('Refusing to replace an unrecognized directory')
  } catch (error) { throw new Error('Refusing to replace a directory without a valid OmnisAgent package marker', { cause: error }) }
}

// Windows may keep a newly copied executable open briefly during indexing.
export async function publishPackage(releaseDirectory, staging, destination) {
  if (dirname(staging) !== releaseDirectory || dirname(destination) !== releaseDirectory || staging === destination || (await lstat(staging)).isSymbolicLink()) throw new Error('Invalid package staging path')
  const marker = JSON.parse(await readFile(join(staging, '.omnis-package.json'), 'utf8'))
  if (marker.package !== 'omnis-agent' || marker.output !== destination) throw new Error('Invalid staged package marker')
  await assertReplaceablePackageDirectory(releaseDirectory, destination)
  const move = async (from, to) => {
    for (let attempt = 0; ; attempt++) {
      try { return await rename(from, to) }
      catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 8) throw error
        await delay(150 * (attempt + 1))
      }
    }
  }
  let previous
  try {
    await lstat(destination)
    previous = staging + '-previous'
    await move(destination, previous)
  } catch (error) { if (error.code !== 'ENOENT') throw error; previous = undefined }
  try { await move(staging, destination) }
  catch (error) { if (previous) await move(previous, destination); throw error }
  if (previous && inside(releaseDirectory, previous)) await rm(previous, { recursive: true, maxRetries: 4, retryDelay: 250 })
}

async function directoryBytes(directory) {
  let bytes = 0
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    bytes += entry.isDirectory() ? await directoryBytes(path) : (await stat(path)).size
  }
  return bytes
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This portable package currently targets Windows only. Build on Windows with the installed Electron distribution.')
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(manifest.version)) throw new Error('Invalid package version')
  for (const path of ['desktop/main.js', 'desktop/preload.cjs', 'server/main.js', 'ui/index.html']) {
    if (!(await stat(join(root, 'dist', path))).isFile()) throw new Error(`Missing build output ${path}; run npm run build first`)
  }

  const electronExecutable = require('electron')
  const electronDirectory = dirname(electronExecutable)
  const probe = [
    'const {DatabaseSync}=require("node:sqlite")',
    'const database=new DatabaseSync(":memory:")',
    'const value=database.prepare("select 1 as value").get().value',
    'database.close()',
    'if(value!==1)process.exit(1)',
    'console.log(JSON.stringify({electron:process.versions.electron,node:process.versions.node,sqlite:process.versions.sqlite}))',
  ].join(';')
  let runtime
  try {
    const { stdout } = await promisify(execFile)(electronExecutable, ['-e', probe], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 30000, encoding: 'utf8',
    })
    runtime = JSON.parse(stdout.trim())
    if (!runtime.electron || !runtime.node || !runtime.sqlite) throw new Error('Incomplete runtime information')
  } catch (error) { throw new Error('The installed Electron runtime cannot run the SQLite daemon: ' + error.message, { cause: error }) }

  await mkdir(releaseRoot, { recursive: true })
  if ((await lstat(releaseRoot)).isSymbolicLink() || !inside(await realpath(root), await realpath(releaseRoot))) {
    throw new Error('The release directory must be a real directory inside this repository')
  }
  const destination = join(releaseRoot, `OmnisAgent-${manifest.version}-win32-${process.arch}`)
  await assertReplaceablePackageDirectory(releaseRoot, destination)

  const staging = await mkdtemp(join(releaseRoot, '.omnis-package-'))
  let published = false
  try {
    await cp(electronDirectory, staging, {
      recursive: true,
      filter: path => {
        const entry = relative(electronDirectory, path).replaceAll('\\', '/')
        if (entry === 'resources/default_app.asar') return false
        if (entry.startsWith('locales/') && !['locales/en-US.pak', 'locales/zh-CN.pak'].includes(entry)) return false
        return true
      },
    })
    await rename(join(staging, 'electron.exe'), join(staging, 'OmnisAgent.exe'))
    const appDirectory = join(staging, 'resources', 'app')
    await mkdir(appDirectory, { recursive: true })
    await writeFile(join(appDirectory, 'package.json'), JSON.stringify({ name: manifest.name, version: manifest.version, private: true, type: 'module', main: 'dist/desktop/main.js' }, null, 2) + '\n')
    for (const directory of ['desktop', 'server', 'shared', 'ui']) {
      await cp(join(root, 'dist', directory), join(appDirectory, 'dist', directory), { recursive: true, filter: path => !path.endsWith('.map') && !path.endsWith('.ts') })
    }
    await copyCapabilityRuntime(root, appDirectory)
    await cp(join(root, 'scripts', 'data-backup.mjs'), join(staging, 'OmnisAgent-Data.mjs'))
    for (const [filename, content] of Object.entries(desktopDataLaunchers())) await writeFile(join(staging, filename), content, 'utf8')
    await writeFile(join(staging, 'Start-Preview.cmd'), [
      '@echo off', 'setlocal', 'if not defined LOCALAPPDATA exit /b 1',
      'set "OMNIS_DATA_DIR=%LOCALAPPDATA%\\OmnisAgent-Preview-' + manifest.version + '"',
      'set "OMNIS_HOST=127.0.0.1"', 'set "OMNIS_PORT=0"',
      'set "OMNIS_ACCESS_TOKEN="', 'set "OMNIS_API_BASE_URL="', 'set "OMNIS_API_KEY="',
      'set "OMNIS_API_PROTOCOL="', 'set "OMNIS_MODEL="', 'set "OMNIS_ARCHIVIST_MODEL="',
      'set "OPENAI_API_KEY="', 'set "ELECTRON_RUN_AS_NODE="',
      'start "" "%~dp0OmnisAgent.exe" "--user-data-dir=%OMNIS_DATA_DIR%\\profile"', '',
    ].join('\r\n'), 'utf8')
    await writeFile(join(staging, 'Start-Desktop-LAN.cmd'), '@echo off\r\nsetlocal\r\nset "OMNIS_HOST=0.0.0.0"\r\nstart "" "%~dp0OmnisAgent.exe"\r\n', 'utf8')
    await writeFile(join(staging, 'README.txt'), [
      `OmnisAgent ${manifest.version} — Windows portable desktop`,
      '',
      'Open OmnisAgent.exe for the local desktop.',
      'Start-Preview.cmd uses a separate versioned app data folder and a private loopback port. Native tools and projects you select are still real.',
      'Start-Desktop-LAN.cmd enables LAN binding. Reveal pairing details in Settings.',
      'Windows firewall must allow the chosen LAN port. Default port: 4318.',
      'The default close action stops the daemon started by this desktop and its active work.',
      'An already running compatible external daemon is reused and is not stopped by closing this desktop.',
      'No service or startup registration is installed. Nothing runs while this Windows host is off.',
      'Data and token: %LOCALAPPDATA%\\OmnisAgent (or OMNIS_DATA_DIR). Keep this directory private.',
      'Offline backup: close OmnisAgent, then run Backup-Data.cmd "D:\\OmnisAgent-backup" and Verify-Data-Backup.cmd "D:\\OmnisAgent-backup". Restore-Data.cmd "D:\\OmnisAgent-backup" "D:\\OmnisAgent-restored" restores only into a new data directory.',
      'Backups contain private workspace data and protected model settings. Store backup folders securely.',
      '',
      `Bundled Electron ${runtime.electron}; Node ${runtime.node}; SQLite ${runtime.sqlite}.`,
      'SQLite capability was checked using the actual Electron executable in Node mode.',
      'Only English and Simplified Chinese Chromium locales are included.',
      'Add and activate OpenAI-compatible API connections in Settings. Existing environment configuration is also supported.',
      'Install and sign in to Codex, Claude Code, Gemini CLI or DeepSeek Harness separately. Restart the service to discover them.',
      'This unsigned portable package may trigger Windows SmartScreen.',
      '',
    ].join('\r\n'), 'utf8')
    await writeFile(join(staging, '.omnis-package.json'), JSON.stringify({ package: 'omnis-agent', version: manifest.version, output: destination, runtime, locales: ['en-US', 'zh-CN'] }, null, 2) + '\n')
    if (!inside(releaseRoot, destination) || !inside(releaseRoot, staging)) throw new Error('Package cleanup containment check failed')
    await publishPackage(releaseRoot, staging, destination)
    published = true
    const bytes = await directoryBytes(destination)
    console.log(JSON.stringify({ package: destination, bytes, mebibytes: Number((bytes / 1024 / 1024).toFixed(2)), runtime }))
  } finally {
    if (!published && inside(releaseRoot, staging)) await rm(staging, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`Packaging failed: ${error.message}`); process.exitCode = 1 })
}
