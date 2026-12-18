import { createServer, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { extname, isAbsolute, join, resolve } from 'node:path'

let runner: Promise<string> | undefined
async function locateRunner(): Promise<string> {
  const source = new URL('./native/OmnisJobRunner.cs', import.meta.url)
  if (await stat(fileURLToPath(source)).then(info => info.isFile()).catch(() => false)) {
    const module = await import(new URL('./build-native.mjs', import.meta.url).href) as { buildWindowsRunner(): Promise<string> }
    return module.buildWindowsRunner()
  }
  const manifest = JSON.parse(await readFile(new URL('./native/runner.json', import.meta.url), 'utf8'))
  if (!/^omnis-job-runner-[0-9a-f]{16}\.exe$/.test(manifest.filename)) throw new Error('Invalid Windows process owner manifest')
  const path = fileURLToPath(new URL(`./native/${manifest.filename}`, import.meta.url))
  if (!(await stat(path)).isFile()) throw new Error('Windows process owner is missing; rebuild the application')
  return path
}

async function resolveExecutable(command: string, cwd: string, env = process.env): Promise<string> {
  if (isAbsolute(command) || command.includes('\\') || command.includes('/')) return resolve(cwd, command)
  const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  for (const directory of path.split(';').filter(Boolean)) {
    const candidate = join(directory.replace(/^"|"$/g, ''), extname(command) ? command : command + '.exe')
    if (await stat(candidate).then(info => info.isFile()).catch(() => false)) return candidate
  }
  const error = new Error(`Executable not found: ${command}`) as NodeJS.ErrnoException
  error.code = 'ENOENT'; throw error
}

export async function windowsRunner(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  command = await resolveExecutable(command, cwd, env)
  const executable = await (runner ??= locateRunner())
  const name = `omnis-job-${process.pid}-${randomUUID()}`
  const pipe = `\\\\.\\pipe\\${name}`
  let connection: Socket | undefined, cancelled = false
  const server = createServer(socket => {
    if (connection) { socket.destroy(); return }
    connection = socket
    socket.on('error', () => {})
    if (cancelled) socket.end('cancel\n')
  })
  await new Promise<void>((resolveListen, reject) => { server.once('error', reject); server.listen(pipe, () => { server.removeListener('error', reject); resolveListen() }) })
  return {
    command: executable,
    args: [String(process.pid), name, command, ...args],
    cancel() { cancelled = true; connection?.end('cancel\n') },
    close() { connection?.destroy(); server.close() }
  }
}
