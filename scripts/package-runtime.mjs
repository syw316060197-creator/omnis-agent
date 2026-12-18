import { cp, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

// Only the synchronous release WASM runtime is shipped. Vue is already bundled
// by Vite; Electron and all developer tooling stay out of these dependencies.
export async function copyCapabilityRuntime(repository, destination) {
  for (const name of ['quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync', '@jitl/quickjs-ffi-types']) {
    const target = join(destination, 'node_modules', name)
    await mkdir(target, { recursive: true })
    await cp(join(repository, 'node_modules', name), target, { recursive: true, filter: path => !path.endsWith('.map') && !path.endsWith('.ts') && !path.endsWith('.tsbuildinfo') })
  }
}
