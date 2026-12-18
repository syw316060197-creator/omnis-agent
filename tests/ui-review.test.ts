import test from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '../src/ui/api.ts'
import { SubmissionLedger, taskActivity } from '../src/ui/state.ts'
import { submitWithIdentity } from '../src/ui/submission.ts'
import { PreviewPlacement, canEmbedPreview } from '../src/ui/preview.ts'
import { activateWebLink } from '../src/ui/navigation.ts'
import type { BrowserBounds, DesktopBridge } from '../src/shared/types.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

for (const key of ['session-1', 'retry:turn-1']) {
  test(`${key}: accepted request with lost response keeps identity through auth failure and re-pairing`, async () => {
    const data = new Map<string, string>()
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) }, removeItem: (key: string) => { data.delete(key) } }
    let sequence = 0
    let ledger = new SubmissionLedger(storage, () => `request-${++sequence}`)
    const accepted = new Set<string>()
    const payload = { prompt: '检查工作区', engineId: 'local' }
    await assert.rejects(submitWithIdentity(ledger, key, payload, async submission => {
      accepted.add(submission.clientRequestId)
      throw new TypeError('response lost after acceptance')
    }))
    await assert.rejects(submitWithIdentity(ledger, key, payload, async () => { throw new ApiError('expired', 401) }))
    ledger = new SubmissionLedger(storage, () => `request-${++sequence}`)
    assert.equal(ledger.pending(key)?.clientRequestId, 'request-1')
    await submitWithIdentity(ledger, key, payload, async submission => { accepted.add(submission.clientRequestId); return { accepted: true } })
    assert.equal(accepted.size, 1)
    assert.equal(ledger.pending(key), null)
  })
}

test('a later rejection cannot prove an earlier uncertain attempt was not accepted', async () => {
  const ledger = new SubmissionLedger(undefined, () => 'accepted-request')
  const payload = { prompt: '检查工作区', engineId: 'local' }
  await assert.rejects(submitWithIdentity(ledger, 's', payload, async () => { throw new TypeError('lost') }))
  await assert.rejects(submitWithIdentity(ledger, 's', payload, async () => { throw new ApiError('changed server validation', 400) }))
  assert.equal(ledger.pending('s')?.clientRequestId, 'accepted-request')
  ledger.reconcile('s', [{ clientRequestId: 'accepted-request' }])
  assert.equal(ledger.pending('s'), null)
})

test('a first definitive validation failure releases its rejected payload for correction', async () => {
  const ledger = new SubmissionLedger(undefined, () => 'new-request')
  await assert.rejects(submitWithIdentity(ledger, 's', { prompt: 'too long', engineId: 'local' }, async () => { throw new ApiError('validation', 400) }))
  assert.equal(ledger.pending('s'), null)
})

test('native preview only embeds where inspector is inline rather than a drawer', () => {
  assert.equal(canEmbedPreview(390), false)
  assert.equal(canEmbedPreview(1200), false)
  assert.equal(canEmbedPreview(1279), false)
  assert.equal(canEmbedPreview(1280), true)
})

test('unmount during inspection invalidates placement before it can recreate the native view', async () => {
  const inspected = deferred<{ url: string; title: string; text: string }>()
  const inspectionStarted = deferred<void>()
  let nativeView = false
  let navigations = 0
  const bridge = {
    browserNavigate: async (url: string) => { nativeView = true; navigations++; return { url } },
    browserHide: async () => { nativeView = false },
    browserInspect: async () => { inspectionStarted.resolve(); return inspected.promise },
  }
  const placement = new PreviewPlacement(bridge, () => ({ allowed: true, url: 'https://example.com/', bounds: { x: 0, y: 0, width: 300, height: 200 } }), () => {})
  await placement.place(true)
  const repositioning = placement.place()
  await inspectionStarted.promise
  await placement.dispose()
  inspected.resolve({ url: 'https://example.com/next', title: 'Next', text: '' })
  await repositioning
  await placement.place(true)
  assert.equal(navigations, 1)
  assert.equal(nativeView, false)
})

test('hide during navigation closes a late-created native view before another placement', async () => {
  const started = deferred<void>()
  const finished = deferred<void>()
  let nativeView = false
  const bridge = {
    browserNavigate: async (url: string) => { started.resolve(); await finished.promise; nativeView = true; return { url } },
    browserHide: async () => { nativeView = false },
    browserInspect: async () => ({ url: 'https://example.com/', title: '', text: '' }),
  }
  const placement = new PreviewPlacement(bridge, () => ({ allowed: true, url: 'https://example.com/', bounds: { x: 0, y: 0, width: 300, height: 200 } }), () => {})
  const opening = placement.place(true)
  await started.promise
  await placement.hide()
  finished.resolve()
  await opening
  assert.equal(nativeView, false)
})

test('preview reads current layout bounds after inspection resolves', async () => {
  const inspected = deferred<{ url: string; title: string; text: string }>()
  const started = deferred<void>()
  let bounds: BrowserBounds = { x: 10, y: 20, width: 300, height: 200 }
  let placed: BrowserBounds | undefined
  const bridge = {
    browserNavigate: async (url: string, value: BrowserBounds) => { placed = value; return { url } },
    browserHide: async () => {},
    browserInspect: async () => { started.resolve(); return inspected.promise },
  }
  const placement = new PreviewPlacement(bridge, () => ({ allowed: true, url: 'https://example.com/', bounds }), () => {})
  await placement.place(true)
  const resizing = placement.place()
  await started.promise
  bounds = { x: 40, y: 50, width: 320, height: 240 }
  inspected.resolve({ url: 'https://example.com/', title: '', text: '' })
  await resizing
  assert.deepEqual(placed, { x: 40, y: 50, width: 320, height: 240 })
})

test('a resize cannot replace an explicit pending destination with the old page address', async () => {
  let current = 'https://example.com/old'
  let displayed = current
  const bridge = {
    browserNavigate: async (url: string) => { displayed = url; return { url } },
    browserHide: async () => {},
    browserInspect: async () => ({ url: displayed, title: '', text: '' }),
  }
  const placement = new PreviewPlacement(bridge, () => ({ allowed: true, url: current, bounds: { x: 0, y: 0, width: 300, height: 200 } }), url => { current = url })
  await placement.place(true)
  current = 'https://example.com/new'
  const requested = placement.place(true)
  const resized = placement.place()
  await Promise.all([requested, resized])
  assert.equal(displayed, 'https://example.com/new')
})

test('desktop link activation delegates a validated URL while web links retain browser navigation', async () => {
  let prevented = 0
  const event = { preventDefault: () => { prevented++ } }
  const opened: string[] = []
  const bridge: Pick<DesktopBridge, 'openExternal'> = { openExternal: async url => { opened.push(url) } }
  await activateWebLink(event, 'https://example.com/project', bridge)
  assert.equal(prevented, 1)
  assert.deepEqual(opened, ['https://example.com/project'])
  await activateWebLink(event, 'https://example.com/web')
  assert.equal(prevented, 1)
  for (const url of ['javascript:alert(1)', 'file:///C:/data', 'https://user:secret@example.com/']) {
    await assert.rejects(activateWebLink(event, url, bridge))
  }
  assert.equal(opened.length, 1)
  assert.equal(prevented, 4)
})

test('disconnected task presentation identifies last-observed rather than confirmed activity', () => {
  assert.equal(taskActivity([{ status: 'running' }], 'online').kind, 'running')
  assert.equal(taskActivity([{ status: 'queued' }], 'online').kind, 'queued')
  for (const connection of ['offline', 'reconnecting', 'connecting'] as const) {
    assert.equal(taskActivity([{ status: 'running' }], connection).kind, 'unconfirmed')
    assert.equal(taskActivity([{ status: 'queued' }], connection).kind, 'unconfirmed')
  }
})
