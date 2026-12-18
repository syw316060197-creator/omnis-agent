import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'

interface CredentialProtector { protect(value: string): Promise<string>; unprotect(value: string): Promise<string> }
const fail = () => new Error('Saved credential protection is unavailable for this operating-system user')
const MAX_BYTES = 131072

/** DPAPI input and output are ASCII base64; secrets never enter process arguments. */
async function dpapi(input: string, operation: 'Protect' | 'Unprotect', directory: string): Promise<string> {
  if (input.length > MAX_BYTES) throw fail()
  const script = `$ErrorActionPreference='Stop';try{Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());$r=[Security.Cryptography.ProtectedData]::${operation}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Convert]::ToBase64String($r))}catch{exit 1}`
  const env = { ...process.env }
  delete env.OMNIS_API_KEY; delete env.OMNIS_ACCESS_TOKEN
  return new Promise((resolve, reject) => {
    const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { cwd: directory, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = '', bytes = 0, failed = false
    const stop = () => { failed = true; child.kill() }
    const timer = setTimeout(stop, 10000)
    const accept = (chunk: Buffer, stdout: boolean) => { bytes += chunk.length; if (bytes > MAX_BYTES) { stop(); return }; if (stdout) output += chunk.toString('ascii') }
    child.stdout.on('data', chunk => accept(chunk, true))
    child.stderr.on('data', chunk => accept(chunk, false))
    child.stdin.on('error', () => {})
    child.once('error', () => { clearTimeout(timer); reject(fail()) })
    child.once('close', code => {
      clearTimeout(timer)
      if (failed || code !== 0 || !output || !/^[A-Za-z0-9+/]+={0,2}$/.test(output)) reject(fail())
      else resolve(output)
    })
    child.stdin.end(input, 'ascii')
  })
}

export async function createCredentialProtector(directory: string): Promise<CredentialProtector> {
  if (process.platform === 'win32') return {
    async protect(value) { return 'dpapi-v1:' + await dpapi(Buffer.from(value, 'utf8').toString('base64'), 'Protect', directory) },
    async unprotect(value) {
      if (!value.startsWith('dpapi-v1:')) throw fail()
      return Buffer.from(await dpapi(value.slice(9), 'Unprotect', directory), 'base64').toString('utf8')
    }
  }
  // Portable fallback: a private local key, not operating-system user protection.
  // Anyone able to read both the key and ciphertext can recover these secrets.
  const path = join(directory, 'model-config.key')
  let key: Buffer
  try { key = await readFile(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw fail()
    const generated = randomBytes(32)
    try { const file = await open(path, 'wx', 0o600); try { await file.writeFile(generated); await file.sync() } finally { await file.close() }; key = generated }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw fail(); key = await readFile(path) }
  }
  if (key.length !== 32) throw fail()
  return {
    async protect(value) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return 'local-v1:' + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')
    },
    async unprotect(value) {
      if (!value.startsWith('local-v1:') || value.length > MAX_BYTES) throw fail()
      try {
        const bytes = Buffer.from(value.slice(9), 'base64')
        if (bytes.length < 28) throw fail()
        const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); cipher.setAuthTag(bytes.subarray(12, 28))
        return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')
      } catch { throw fail() }
    }
  }
}
