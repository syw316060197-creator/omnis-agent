import test from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '../src/ui/api.ts'
import { SubmissionLedger } from '../src/ui/state.ts'
import { submitWithIdentity } from '../src/ui/submission.ts'

for (const outcome of ['receipt', 'rejection'] as const) {
  test(`late ${outcome} settles only its captured UUID when the same key has a newer pending submission`, async () => {
    let next = 0, resolve!: (value: string) => void, reject!: (cause: unknown) => void
    const ledger = new SubmissionLedger(undefined, () => `id-${++next}`)
    const first = submitWithIdentity(ledger, 'session-a', { prompt: 'first', engineId: 'local' }, () => new Promise<string>((done, fail) => { resolve = done; reject = fail }))
    const observed = first.catch(cause => cause)
    assert.equal(ledger.reconcile('session-a', [{ clientRequestId: 'id-1' }]), true)
    ledger.begin('session-a', { prompt: 'second', engineId: 'local' })
    if (outcome === 'receipt') resolve('confirmed')
    else reject(new ApiError('earlier request rejected', 409))
    await observed
    assert.deepEqual(ledger.pending('session-a'), { prompt: 'second', engineId: 'local', clientRequestId: 'id-2' })
  })
}
