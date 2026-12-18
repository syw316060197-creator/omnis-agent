import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, stat, unlink, writeFile, rename } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const moduleDir = dirname(fileURLToPath(import.meta.url))
export async function buildWindowsRunner() {
  if (process.platform !== 'win32') return null
  const source = join(moduleDir, 'native', 'OmnisJobRunner.cs')
  const digest = createHash('sha256').update(await readFile(source)).digest('hex').slice(0, 16)
  const outputDirectory = resolve(moduleDir, '..', '..', 'dist', 'server', 'native')
  const filename = `omnis-job-runner-${digest}.exe`
  const target = join(outputDirectory, filename)
  await mkdir(outputDirectory, { recursive: true })
  if (!await stat(target).then(info => info.isFile()).catch(() => false)) {
    const windows = process.env.SystemRoot || 'C:\\Windows'
    const candidates = ['Framework64', 'Framework'].map(architecture => join(windows, 'Microsoft.NET', architecture, 'v4.0.30319', 'csc.exe'))
    let compiler
    for (const candidate of candidates) if (await stat(candidate).then(info => info.isFile()).catch(() => false)) { compiler = candidate; break }
    if (!compiler) throw new Error('Building the Windows process owner requires the Windows .NET Framework C# compiler')
    const temporary = join(outputDirectory, `.omnis-job-runner-${randomUUID()}.exe`)
    try {
      await new Promise((resolveBuild, reject) => {
        const child = spawn(compiler, ['/nologo', '/target:exe', '/platform:anycpu', '/optimize+', `/out:${temporary}`, source], { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
        let output = ''
        const append = chunk => { if (output.length < 65536) output += String(chunk) }
        child.stdout.on('data', append); child.stderr.on('data', append)
        const timer = setTimeout(() => { child.kill(); reject(new Error('Windows process owner compilation timed out')) }, 30000)
        child.once('error', error => { clearTimeout(timer); reject(error) })
        child.once('close', code => { clearTimeout(timer); code === 0 ? resolveBuild() : reject(new Error(`Windows process owner compilation failed: ${output}`)) })
      })
      // Hashed immutable outputs allow concurrent source tests/builds safely.
      await copyFile(temporary, target, constants.COPYFILE_EXCL).catch(error => { if (error.code !== 'EEXIST') throw error })
    } finally { await unlink(temporary).catch(() => {}) }
  }
  const manifestTemp = join(outputDirectory, `.runner-${randomUUID()}.json`)
  await writeFile(manifestTemp, JSON.stringify({ filename }) + '\n')
  await rename(manifestTemp, join(outputDirectory, 'runner.json'))
  return target
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  buildWindowsRunner().then(path => { if (path) process.stdout.write(`Built Windows process owner: ${path}\n`) }).catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
}
