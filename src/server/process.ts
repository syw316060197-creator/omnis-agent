import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { windowsRunner } from './windows-runner.js'

export interface ProcessOptions {
  cwd: string
  signal?: AbortSignal
  timeoutMs?: number
  maxOutputBytes?: number
  input?: string
  env?: NodeJS.ProcessEnv
  strictStdoutUtf8?: boolean
  onLine?: (line: string) => void
}
export interface ProcessResult { stdout: string; stderr: string; code: number }

function killUnixProcessGroup(pid: number): void {
  try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch {} }
}

export async function runProcess(command: string, args: string[], options: ProcessOptions): Promise<ProcessResult> {
  if (options.signal?.aborted) throw new Error('Execution cancelled')
  const owned = process.platform === 'win32' ? await windowsRunner(command, args, options.cwd, options.env) : undefined
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) { owned?.close(); reject(new Error('Execution cancelled')); return }
    let child: ChildProcessWithoutNullStreams
    try { child = spawn(owned?.command ?? command, owned?.args ?? args, { cwd: options.cwd, env: options.env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] }) }
    catch (error) { owned?.close(); reject(error); return }
    const decoder = new StringDecoder('utf8')
    const strictDecoder = options.strictStdoutUtf8 ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }) : undefined
    let stdout = '', stderr = '', pending = '', bytes = 0, failure: Error | undefined
    const stop = (error: Error) => {
      if (!failure) failure = error
      if (owned) owned.cancel()
      else if (child.pid) killUnixProcessGroup(child.pid)
    }
    const abort = () => stop(new Error('Execution cancelled'))
    options.signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => stop(new Error('Execution timed out')), options.timeoutMs ?? 600000)
    const clean = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); owned?.close() }
    const accept = (chunk: Buffer, isError: boolean) => {
      bytes += chunk.byteLength
      if (bytes > (options.maxOutputBytes ?? 1048576)) { stop(new Error('Process output limit exceeded')); return }
      if (isError) { stderr += chunk.toString('utf8'); return }
      let text: string
      try { text = strictDecoder ? strictDecoder.decode(chunk, { stream: true }) : decoder.write(chunk) }
      catch { stop(new Error('Process stdout contains invalid UTF-8')); return }
      stdout += text
      if (options.onLine) {
        pending += text
        if (pending.length > 262144 && !pending.includes('\n')) { stop(new Error('Process line output limit exceeded')); return }
        let end: number
        while ((end = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, end).replace(/\r$/, ''); pending = pending.slice(end + 1)
          try { if (line) options.onLine(line) } catch (error) { stop(error instanceof Error ? error : new Error('Invalid process output')) }
        }
      }
    }
    child.stdout.on('data', (chunk: Buffer) => accept(chunk, false))
    child.stderr.on('data', (chunk: Buffer) => accept(chunk, true))
    child.stdin.on('error', () => {})
    child.once('error', error => { failure = error })
    child.once('close', async code => {
      clean()
      if (failure) { reject(failure); return }
      let remainder: string
      try { remainder = strictDecoder ? strictDecoder.decode() : decoder.end() }
      catch { reject(new Error('Process stdout contains invalid UTF-8')); return }
      stdout += remainder; pending += remainder
      if (options.onLine && pending.trim()) {
        try { options.onLine(pending.trim()) } catch (error) { reject(error); return }
      }
      resolve({ stdout, stderr, code: code ?? -1 })
    })
    child.stdin.end(options.input ?? '')
  })
}

export function engineEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.OMNIS_ACCESS_TOKEN
  delete env.OMNIS_API_KEY
  return env
}
