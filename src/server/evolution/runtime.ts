import { Worker } from 'node:worker_threads'
import { performance } from 'node:perf_hooks'
import type { InputSchema, JsonValue, SandboxResult } from '../../shared/evolution.js'
import { HttpError } from '../errors.js'
import { assertInput, assertJsonValue, MAX_JSON_BYTES } from './schema.js'

export { assertSchema, assertInput } from './schema.js'

let activeWorkers = 0

/** Each call owns a fresh WASM instance; no guest values or host capabilities are shared. */
export async function runSolid(source: string, input: JsonValue, schema: InputSchema, signal?: AbortSignal): Promise<SandboxResult> {
  if (signal?.aborted) throw new HttpError(499, 'Sandbox execution cancelled')
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source, 'utf8') > MAX_JSON_BYTES) throw new HttpError(400, 'Sandbox source must contain 1–65536 UTF-8 bytes')
  assertInput(schema, input)
  const inputJson = JSON.stringify(input)
  if (activeWorkers >= 2) throw new HttpError(429, 'Sandbox capacity reached; at most two workers may execute')
  activeWorkers++
  const started = performance.now()
  let worker: Worker
  try {
    worker = new Worker(new URL('./sandbox-worker.mjs', import.meta.url), {
      workerData: { source, inputJson }, execArgv: [], env: {}, stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
    })
  } catch {
    activeWorkers--
    throw new HttpError(500, 'Sandbox worker could not start')
  }
  worker.stdout?.resume(); worker.stderr?.resume()
  return new Promise<SandboxResult>((resolve, reject) => {
    let settled = false
    const finish = async (error?: Error, result?: SandboxResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      // Keep the slot occupied until termination finishes, including on success.
      try { await worker.terminate() } catch { error ??= new HttpError(500, 'Sandbox worker termination failed') }
      activeWorkers--
      if (error) reject(error)
      else resolve(result!)
    }
    const abort = () => { void finish(new HttpError(499, 'Sandbox execution cancelled')) }
    const timer = setTimeout(() => { void finish(new HttpError(408, 'Sandbox wall-clock deadline exceeded (5 seconds)')) }, 5000)
    signal?.addEventListener('abort', abort, { once: true })
    worker.once('error', () => { void finish(new HttpError(422, 'Sandbox execution failed or worker memory limit exceeded')) })
    worker.once('exit', () => { void finish(new HttpError(422, 'Sandbox worker exited before producing a result')) })
    worker.once('message', (message: unknown) => {
      try {
        if (message === null || typeof message !== 'object') throw new Error('invalid worker message')
        const body = message as { ok?: boolean; json?: unknown; error?: unknown; timedOut?: boolean }
        if (body.ok !== true) {
          const error = typeof body.error === 'string' ? body.error.slice(0, 500) : 'Sandbox execution failed'
          void finish(new HttpError(body.timedOut ? 408 : 422, error)); return
        }
        if (typeof body.json !== 'string' || Buffer.byteLength(body.json, 'utf8') > MAX_JSON_BYTES) throw new Error('invalid output size')
        const output: unknown = JSON.parse(body.json)
        assertJsonValue(output, 'Sandbox output')
        void finish(undefined, { output, durationMs: performance.now() - started })
      } catch { void finish(new HttpError(422, 'Sandbox output is not bounded valid JSON')) }
    })
    if (signal?.aborted) abort()
  })
}
