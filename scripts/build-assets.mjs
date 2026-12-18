import { cp, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const destination = fileURLToPath(new URL('../dist/server/evolution/', import.meta.url))
await mkdir(destination, { recursive: true })
await cp(new URL('../src/server/evolution/sandbox-worker.mjs', import.meta.url), new URL('../dist/server/evolution/sandbox-worker.mjs', import.meta.url))
