import assert from 'node:assert/strict'
import test from 'node:test'
import { PreviewNavigation } from '../src/desktop/preview-navigation.js'

// A deferred browser boundary lets tests drive Chromium's completion/abort order;
// URL selection, duplicate suppression, and stale-load handling remain production code.
function browser() {
  let url = ''
  let destroyed = false
  const requests: { url: string; finish(finalUrl?: string): void; fail(error: Error): void }[] = []
  return {
    requests,
    getURL: () => { if (destroyed) throw new Error('webContents destroyed'); return url },
    isDestroyed: () => destroyed,
    loadURL: (destination: string) => new Promise<void>((resolve, reject) => {
      requests.push({ url: destination, finish: (finalUrl = destination) => { url = finalUrl; resolve() }, fail: reject })
    }),
    pageNavigates: (destination: string) => { url = destination },
    destroy: () => { destroyed = true },
  }
}

async function letNavigationStart() { await Promise.resolve() }

test('a completed address can be reopened after an in-page link changes the displayed URL', async () => {
  const page = browser()
  const navigation = new PreviewNavigation(page)
  const first = navigation.navigate('https://example.com/a')
  await letNavigationStart()
  page.requests[0].finish()
  assert.deepEqual(await first, { url: 'https://example.com/a' })
  page.pageNavigates('https://example.com/b')
  const reopened = navigation.navigate('https://example.com/a')
  await letNavigationStart()
  assert.equal(page.requests.length, 2, 'the original URL must be loaded again after the page moved elsewhere')
  page.requests[1].finish()
  assert.deepEqual(await reopened, { url: 'https://example.com/a' })
})

test('duplicate bounds updates wait for the same pending navigation and report its final redirected URL', async () => {
  const page = browser()
  page.pageNavigates('https://example.com/old')
  const navigation = new PreviewNavigation(page)
  const first = navigation.navigate('https://example.com/new')
  const duplicate = navigation.navigate('https://example.com/new')
  let settled = false
  void duplicate.then(() => { settled = true })
  await letNavigationStart()
  assert.equal(settled, false, 'a resize must not claim an unfinished navigation has completed')
  assert.equal(page.requests.length, 1)
  page.requests[0].finish('https://example.com/redirected')
  assert.deepEqual(await Promise.all([first, duplicate]), [
    { url: 'https://example.com/redirected' }, { url: 'https://example.com/redirected' },
  ])
  await navigation.navigate('https://example.com/redirected')
  assert.equal(page.requests.length, 1, 'the visible document only needs its bounds updated')
})

test('an aborted older load cannot clear the current pending navigation or surface a stale error', async () => {
  const page = browser()
  const navigation = new PreviewNavigation(page)
  const old = navigation.navigate('https://example.com/a')
  const latest = navigation.navigate('https://example.com/b')
  const oldOutcome = old.then(value => ({ value }), error => ({ error }))
  await letNavigationStart()
  page.requests[0].fail(new Error('ERR_ABORTED'))
  assert.deepEqual(await oldOutcome, { value: { url: 'https://example.com/b' } })
  const duplicate = navigation.navigate('https://example.com/b')
  await letNavigationStart()
  assert.equal(page.requests.length, 2, 'the older failure must not trigger a duplicate of the current load')
  page.requests[1].finish()
  assert.deepEqual(await Promise.all([latest, duplicate]), [{ url: 'https://example.com/b' }, { url: 'https://example.com/b' }])
})

test('requesting the still-visible document cancels a different pending load rather than ignoring the request', async () => {
  const page = browser()
  page.pageNavigates('https://example.com/a')
  const navigation = new PreviewNavigation(page)
  const pending = navigation.navigate('https://example.com/b')
  const pendingOutcome = pending.catch(() => undefined)
  const restored = navigation.navigate('https://example.com/a')
  await letNavigationStart()
  assert.deepEqual(page.requests.map(request => request.url), ['https://example.com/b', 'https://example.com/a'])
  page.requests[0].fail(new Error('ERR_ABORTED'))
  page.requests[1].finish()
  await pendingOutcome
  assert.deepEqual(await restored, { url: 'https://example.com/a' })
})

test('an active navigation failure is surfaced and the same address can be retried', async () => {
  const page = browser()
  const navigation = new PreviewNavigation(page)
  const failed = navigation.navigate('https://example.com/a')
  const rejection = assert.rejects(failed, /connection failed/)
  await letNavigationStart()
  page.requests[0].fail(new Error('connection failed'))
  await rejection
  const retry = navigation.navigate('https://example.com/a')
  await letNavigationStart()
  assert.equal(page.requests.length, 2)
  page.requests[1].finish()
  await retry
})

test('a late successful load cannot clear a newer pending navigation', async () => {
  const page = browser()
  const navigation = new PreviewNavigation(page)
  const old = navigation.navigate('https://example.com/a')
  await letNavigationStart()
  const latest = navigation.navigate('https://example.com/b')
  await letNavigationStart()
  page.requests[0].finish()
  assert.deepEqual(await old, { url: 'https://example.com/b' })
  const duplicate = navigation.navigate('https://example.com/b')
  await letNavigationStart()
  assert.equal(page.requests.length, 2)
  page.requests[1].finish()
  await Promise.all([latest, duplicate])
})

test('explicit reload loads the current document again without breaking pending duplicate suppression', async () => {
  const page = browser()
  page.pageNavigates('https://example.com/a')
  const navigation = new PreviewNavigation(page)
  const reload = navigation.navigate('https://example.com/a', true)
  const boundsUpdate = navigation.navigate('https://example.com/a')
  await letNavigationStart()
  assert.equal(page.requests.length, 1)
  page.requests[0].finish()
  await Promise.all([reload, boundsUpdate])
})

test('closing a preview invalidates its pending load without a stale error from destroyed webContents', async () => {
  const page = browser()
  const navigation = new PreviewNavigation(page)
  const pending = navigation.navigate('https://example.com/a')
  const result = pending.then(value => ({ value }), error => ({ error }))
  await letNavigationStart()
  navigation.reset()
  page.destroy()
  page.requests[0].fail(new Error('webContents destroyed'))
  assert.deepEqual(await result, { value: { url: 'https://example.com/a' } })
})
