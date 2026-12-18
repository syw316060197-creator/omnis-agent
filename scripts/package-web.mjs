import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertReplaceablePackageDirectory, publishPackage } from './package-desktop.mjs'
import { copyCapabilityRuntime } from './package-runtime.mjs'
import { webDataLaunchers } from './data-backup-launchers.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const releaseRoot = join(root, 'release')
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(manifest.version)) throw new Error('Invalid package version')
for (const entry of ['server/main.js', 'ui/index.html']) await stat(join(root, 'dist', entry))
await mkdir(releaseRoot, { recursive: true })
const releaseRelative = relative(await realpath(root), await realpath(releaseRoot))
if ((await lstat(releaseRoot)).isSymbolicLink() || releaseRelative.startsWith('..') || isAbsolute(releaseRelative)) throw new Error('Release directory must stay inside repository')
const destination = join(releaseRoot, `OmnisAgent-${manifest.version}-web`)
await assertReplaceablePackageDirectory(releaseRoot, destination)
const staging = await mkdtemp(join(releaseRoot, '.omnis-web-'))
let published = false
try {
  await writeFile(join(staging, 'package.json'), JSON.stringify({ name: manifest.name, version: manifest.version, type: 'module', private: true, scripts: { start: 'node dist/server/main.js' } }, null, 2) + '\n')
  for (const directory of ['server', 'shared', 'ui']) {
    await cp(join(root, 'dist', directory), join(staging, 'dist', directory), { recursive: true, filter: path => !path.endsWith('.map') && !path.endsWith('.ts') })
  }
  await copyCapabilityRuntime(root, staging)
  await cp(join(root, 'README.md'), join(staging, 'SOURCE-README.md'))
  await cp(join(root, 'scripts', 'stop.ps1'), join(staging, 'Stop.ps1'))
  await cp(join(root, 'scripts', 'data-backup.mjs'), join(staging, 'OmnisAgent-Data.mjs'))
  for (const [filename, content] of Object.entries(webDataLaunchers())) await writeFile(join(staging, filename), content, 'utf8')
  await writeFile(join(staging, 'Start-Web.cmd'), [
    '@echo off', 'setlocal', 'cd /d "%~dp0"',
    'where node.exe >nul 2>&1', 'if errorlevel 1 (echo Node.js 22.13 or newer is required. & pause & exit /b 1)',
    'node.exe -e "const [a,b]=process.versions.node.split(\'.\').map(Number);if(a<22||(a===22&&b<13))process.exit(1)"',
    'if errorlevel 1 (echo Update Node.js to 22.13 or newer. & pause & exit /b 1)',
    'if not defined OMNIS_HOST set "OMNIS_HOST=127.0.0.1"',
    'if not defined OMNIS_PORT set "OMNIS_PORT=4318"',
    'echo Open http://127.0.0.1:%OMNIS_PORT% in your browser.',
    'echo Pairing token: %%LOCALAPPDATA%%/OmnisAgent/access-token or your OMNIS_DATA_DIR.',
    'echo Keep this window running. Ctrl+C stops the service.',
    'node.exe dist/server/main.js', 'set "OMNIS_EXIT=%ERRORLEVEL%"',
    'if not "%OMNIS_EXIT%"=="0" pause', 'exit /b %OMNIS_EXIT%', '',
  ].join('\r\n'))
  await writeFile(join(staging, 'Start-Web-LAN.cmd'), '@echo off\r\nsetlocal\r\nset "OMNIS_HOST=0.0.0.0"\r\ncall "%~dp0Start-Web.cmd"\r\n')
  await writeFile(join(staging, 'README.txt'), [
    'OmnisAgent — lightweight browser service',
    'Requires installed Node.js >=22.13. No npm install and no Electron required.',
    'Start-Web.cmd: local browser access. Start-Web-LAN.cmd: trusted LAN access.',
    'Open http://127.0.0.1:4318 and pair using the access-token file in your data directory.',
    'For a phone use the Windows host IPv4 address and the same token. Windows must remain on.',
    'Default data: %LOCALAPPDATA%\\OmnisAgent. Custom data: OMNIS_DATA_DIR.',
    'Browser mode has all daemon features; native embedded preview/screenshots require desktop edition.',
    'Install and sign in to Codex, Claude Code, Gemini CLI or DeepSeek Harness separately. Local reminders do not use a model.',
    'Keep the command window running. Ctrl+C gracefully stops. Stop.ps1 can stop from another window.',
    'Offline backup: stop OmnisAgent, then run Backup-Data.cmd "D:\\OmnisAgent-backup" and Verify-Data-Backup.cmd "D:\\OmnisAgent-backup". Restore-Data.cmd "D:\\OmnisAgent-backup" "D:\\OmnisAgent-restored" restores only into a new data directory.',
    'Backups contain private workspace data and protected model settings. Store backup folders securely.',
    'Raw messages persist. Interrupted tasks are not automatically replayed.',
    '',
  ].join('\r\n'))
  await writeFile(join(staging, '.omnis-package.json'), JSON.stringify({ package: 'omnis-agent', version: manifest.version, output: destination, mode: 'web' }) + '\n')
  await publishPackage(releaseRoot, staging, destination)
  published = true
  console.log(JSON.stringify({ package: destination, requires: 'Node.js >=22.13' }))
} finally {
  if (!published) await rm(staging, { recursive: true, force: true })
}
