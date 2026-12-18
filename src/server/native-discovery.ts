import { constants } from 'node:fs'
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { NativeEngineId } from '../shared/types.js'

export interface NativeCommand { command: string; prefix: string[]; env?: NodeJS.ProcessEnv }
export interface NativeDiscoveryOptions { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }

const definitions: Record<NativeEngineId, { variable: string; names: string[]; packageName: string; entries: string[] }> = {
  codex: { variable: 'OMNIS_CODEX_PATH', names: ['codex'], packageName: '@openai/codex', entries: ['bin/codex.js'] },
  claude: { variable: 'OMNIS_CLAUDE_PATH', names: ['claude'], packageName: '@anthropic-ai/claude-code', entries: ['cli.js'] },
  gemini: { variable: 'OMNIS_GEMINI_PATH', names: ['gemini'], packageName: '@google/gemini-cli', entries: ['bundle/gemini.js', 'dist/index.js'] },
  deepseek: { variable: 'OMNIS_DEEPSEEK_PATH', names: ['dsh', 'deepseek'], packageName: '@deepseek-ai/dsh', entries: ['lib/bin.js'] },
}

export function isNativeEngineId(id: string): id is NativeEngineId {
  return Object.prototype.hasOwnProperty.call(definitions, id)
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(info => info.isFile()).catch(() => false)
}

function inside(root: string, path: string): boolean {
  const child = relative(root, path)
  return child !== '' && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

async function npmEntry(wrapper: string, definition: typeof definitions[NativeEngineId], platform: NodeJS.Platform): Promise<NativeCommand | null> {
  // Never interpret wrapper text. Only known package files can be launched:
  // declared Win32 executables directly, or known JavaScript bins through Node.
  const root = join(dirname(wrapper), 'node_modules', definition.packageName)
  const packageRoot = await realpath(root).catch(() => null)
  if (!packageRoot) return null
  let declared: string[] = []
  try {
    const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    const bin = metadata?.bin
    declared = typeof bin === 'string' ? [bin] : bin && typeof bin === 'object'
      ? definition.names.flatMap(name => typeof bin[name] === 'string' ? [bin[name]] : []) : []
  } catch {}
  for (const entry of [...declared, ...definition.entries]) {
    if (!entry || isAbsolute(entry)) continue
    const candidate = resolve(root, entry)
    const extension = extname(candidate).toLowerCase()
    if (!inside(root, candidate) || !['.js', '.mjs', '.cjs', ...(platform === 'win32' ? ['.exe'] : [])].includes(extension)) continue
    const target = await realpath(candidate).catch(() => null)
    if (!target || !inside(packageRoot, target) || !await isFile(target)) continue
    if (extension === '.exe') return { command: target, prefix: [] }
    return { command: process.execPath, prefix: [candidate] }
  }
  return null
}

async function desktopDeepSeek(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<NativeCommand | null> {
  if (platform !== 'win32' || !env.LOCALAPPDATA || !isAbsolute(env.LOCALAPPDATA)) return null
  const install = join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness')
  const executable = join(install, 'DeepSeek Harness.exe')
  const archive = join(install, 'resources', 'app.asar')
  if (!await isFile(executable) || !await isFile(archive)) return null
  const cli = join(archive, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  return { command: executable, prefix: ['--expose-internals', cli], env: { ELECTRON_RUN_AS_NODE: '1' } }
}

async function desktopCodex(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<string[]> {
  if (platform !== 'win32' || !env.LOCALAPPDATA || !isAbsolute(env.LOCALAPPDATA)) return []
  const root = join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin')
  const folders = await readdir(root, { withFileTypes: true }).catch(() => [])
  const candidates: { path: string; modified: number }[] = []
  for (const folder of folders.slice(0, 30)) {
    if (!folder.isDirectory() || folder.isSymbolicLink()) continue
    const path = join(root, folder.name, 'codex.exe'), info = await stat(path).catch(() => null)
    if (info?.isFile()) candidates.push({ path, modified: info.mtimeMs })
  }
  return candidates.sort((a, b) => b.modified - a.modified).map(item => item.path)
}

/** Discovers only executable files or known npm JavaScript bins; never uses a shell. */
export async function discoverNativeCommand(id: NativeEngineId, options: NativeDiscoveryOptions = {}): Promise<NativeCommand | null> {
  if (!isNativeEngineId(id)) return null
  const env = options.env ?? process.env, platform = options.platform ?? process.platform, definition = definitions[id]
  const configured = env[definition.variable]?.trim()
  const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  // Empty and relative PATH entries imply the daemon's cwd, which is not a
  // trusted command installation directory. Explicit overrides remain allowed.
  const folders = path.split(platform === 'win32' ? ';' : ':').map(folder => folder.replace(/^"|"$/g, '')).filter(folder => isAbsolute(folder))
  const candidates = configured ? [resolve(configured)] : [
    ...(id === 'codex' ? await desktopCodex(env, platform) : []),
    ...folders.flatMap(folder => definition.names.flatMap(name => (platform === 'win32' ? [name + '.exe', name + '.cmd', name + '.ps1', name + '.bat'] : [name]).map(filename => join(folder, filename)))),
  ]
  for (const candidate of [...new Set(candidates)]) {
    if (!await isFile(candidate)) continue
    const extension = extname(candidate).toLowerCase()
    if (['.cmd', '.bat', '.ps1'].includes(extension)) {
      const entry = await npmEntry(candidate, definition, platform)
      if (entry) return entry
      continue
    }
    if (['.js', '.mjs', '.cjs'].includes(extension)) return { command: process.execPath, prefix: [candidate] }
    if (platform === 'win32' && !['.exe', '.com'].includes(extension)) continue
    try {
      await access(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK)
      return { command: candidate, prefix: [] }
    } catch {}
  }
  if (configured) return null
  return id === 'deepseek' ? desktopDeepSeek(env, platform) : null
}

export const findCodex = (): Promise<NativeCommand | null> => discoverNativeCommand('codex')
