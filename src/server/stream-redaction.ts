/** Keep only a suffix that could still become a secret in the next chunk. */
export function deltaRedactor(values: string[], emit: (text: string) => void) {
  const secrets = [...new Set(values.filter(Boolean))].sort((a, b) => b.length - a.length)
  let pending = ''
  const flush = (final: boolean) => {
    for (const secret of secrets) pending = pending.split(secret).join('[redacted]')
    let held = 0
    if (!final) for (const secret of secrets) for (let size = Math.min(secret.length - 1, pending.length); size > held; size--) {
      if (pending.endsWith(secret.slice(0, size))) { held = size; break }
    }
    const ready = pending.slice(0, pending.length - held)
    pending = held ? pending.slice(-held) : ''
    if (ready) emit(ready)
  }
  return { push(text: string) { pending += text; flush(false) }, finish() { flush(true) } }
}
