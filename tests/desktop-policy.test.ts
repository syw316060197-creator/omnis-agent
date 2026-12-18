import assert from 'node:assert/strict'
import test from 'node:test'
import { assertTrustedSender, normalizePreviewBounds, previewUrl, workbenchNavigationAllowed } from '../src/desktop/policy.js'
import { workbenchPath } from '../src/ui/navigation.js'

test('real workbench routes retain desktop IPC trust with bounded selection parameters', () => {
  const origin = 'http://127.0.0.1:4318'
  for (const view of ['chat', 'capabilities', 'guide'] as const) {
    const url = origin + workbenchPath({ view, workspaceId: 'workspace-a', capabilityId: 'capability-a' })
    assert.equal(workbenchNavigationAllowed(url, origin), true)
    assert.doesNotThrow(() => assertTrustedSender({ senderId: 7, isMainFrame: true, frameUrl: url }, 7, origin))
    assert.throws(() => assertTrustedSender({ senderId: 8, isMainFrame: true, frameUrl: url }, 7, origin))
    assert.throws(() => assertTrustedSender({ senderId: 7, isMainFrame: false, frameUrl: url }, 7, origin))
  }
  for (const suffix of ['/?capability=x', '/?workspace=', '/?workspace=a&workspace=b', '/?workspace=a&redirect=b', '/?workspace=https%3A%2F%2Fexample.com', '/?workspace=' + 'a'.repeat(129), '/capabilities?capability=x&capability=y']) {
    assert.equal(workbenchNavigationAllowed(origin + suffix, origin), false, suffix)
  }
})

test('preview accepts only HTTP(S) and never embeds credentials in a URL', () => {
  assert.equal(previewUrl(' https://example.com/a?q=1#page '), 'https://example.com/a?q=1#page')
  assert.equal(previewUrl('http://127.0.0.1:4318/'), 'http://127.0.0.1:4318/')
  for (const url of ['file:///C:/secret', 'javascript:alert(1)', 'data:text/html,hello', 'about:blank', 'https://user:secret@example.com', 'not a URL', '', null]) {
    assert.throws(() => previewUrl(url), /URL|HTTP|credentials/i)
  }
})

test('workbench remains at its exact local app document rather than arbitrary same-origin content', () => {
  const origin = 'http://127.0.0.1:4318'
  assert.equal(workbenchNavigationAllowed(`${origin}/`, origin), true)
  assert.equal(workbenchNavigationAllowed(`${origin}/index.html#session-1`, origin), true)
  assert.equal(workbenchNavigationAllowed(`${origin}/capabilities`, origin), true)
  assert.equal(workbenchNavigationAllowed(origin + '/guide?workspace=workspace-a', origin), true)
  for (const url of [
    origin + '/guide/untrusted', origin + '/guide?redirect=1', origin + '/guide?capability=x',
    'https://example.com/', 'http://localhost:4318/', 'http://127.0.0.1:4319/',
    `${origin}/api/assets/attacker/download`, `${origin}/untrusted.html`, `${origin}/?redirect=https://example.com`,
    `${origin}/capabilities/untrusted`, `${origin}/capabilities?redirect=1`,
    'http://user:password@127.0.0.1:4318/', 'file:///index.html', 'data:text/html,hello',
  ]) assert.equal(workbenchNavigationAllowed(url, origin), false, url)
})

test('IPC requires the current main frame of the one trusted workbench webContents', () => {
  const good = { senderId: 7, frameUrl: 'http://127.0.0.1:4318/', isMainFrame: true }
  assert.doesNotThrow(() => assertTrustedSender(good, 7, 'http://127.0.0.1:4318'))
  for (const changed of [
    { ...good, senderId: 8 }, { ...good, isMainFrame: false },
    { ...good, frameUrl: 'https://example.com/' },
    { ...good, frameUrl: 'http://127.0.0.1:4318/api/assets/1/download' },
    { ...good, frameUrl: '' },
  ]) assert.throws(() => assertTrustedSender(changed, 7, 'http://127.0.0.1:4318'), /trusted|unauthorized/i)
})

test('preview bounds round CSS pixels and clip to the actual viewport', () => {
  assert.deepEqual(normalizePreviewBounds({ x: 100.7, y: 60.2, width: 450.8, height: 360.9 }, { width: 500, height: 400 }), {
    x: 100, y: 60, width: 400, height: 340,
  })
})

test('invalid preview rectangles cannot escape the viewport or exhaust native window dimensions', () => {
  const viewport = { width: 1000, height: 800 }
  for (const bounds of [
    null, {}, { x: -1, y: 0, width: 100, height: 100 }, { x: 0, y: NaN, width: 100, height: 100 },
    { x: 0, y: 0, width: 0, height: 100 }, { x: 0, y: 0, width: Infinity, height: 100 },
    { x: 1000, y: 0, width: 100, height: 100 }, { x: 0, y: 800, width: 100, height: 100 },
    { x: 0, y: 0, width: 1_000_000, height: 100 }, { x: '1', y: 0, width: 100, height: 100 },
  ]) assert.throws(() => normalizePreviewBounds(bounds, viewport), /bounds|rectangle/i)
})
