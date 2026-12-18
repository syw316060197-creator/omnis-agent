import assert from 'node:assert/strict'
import test from 'node:test'
import { BrowserActions, type BrowserActionHost, type BrowserControlRef } from '../src/desktop/browser-actions.js'

type FixtureControl = { id: number; label: string; role: string; sensitive: boolean }

function fixturePage(controls: FixtureControl[]) {
  const calls: { kind: string; value?: unknown }[] = []
  const fresh = (ref: BrowserControlRef) => {
    const control = controls.find(item => item.id === ref.id && item.label === ref.label && item.role === ref.role)
    if (!control || control.sensitive) throw new Error('The page changed; refresh its controls')
    return control
  }
  const host: BrowserActionHost = {
    readControls: async () => controls,
    click: async ref => {
      if (fresh(ref).role === 'text') throw new Error('Choose a clickable control')
      calls.push({ kind: 'click', value: ref })
    },
    focusText: async ref => {
      if (fresh(ref).role !== 'text') throw new Error('Choose a text field')
      calls.push({ kind: 'focus', value: ref })
    },
    insertText: async value => { calls.push({ kind: 'type', value }) },
    scroll: async direction => { calls.push({ kind: 'scroll', value: direction }) },
  }
  return { actions: new BrowserActions(host), calls }
}

test('browser control inventory hides credential fields and malformed controls', async () => {
  const { actions } = fixturePage([
    { id: 0, label: 'Search', role: 'text', sensitive: false },
    { id: 1, label: 'Continue', role: 'button', sensitive: false },
    { id: 2, label: 'Password', role: 'text', sensitive: true },
    { id: 3, label: 'Sign in', role: 'button', sensitive: true },
    { id: -1, label: 'Bad index', role: 'link', sensitive: false },
    { id: 4, label: '   ', role: 'button', sensitive: false },
    { id: 5, label: 'Odd control', role: 'checkbox', sensitive: false },
    { id: 6, label: 'Author', role: 'text', sensitive: false },
    { id: 7, label: 'Login', role: 'text', sensitive: false },
  ])

  assert.deepEqual(await actions.controls(), [
    { id: 0, label: 'Search', role: 'text' },
    { id: 1, label: 'Continue', role: 'button' },
    { id: 6, label: 'Author', role: 'text' },
  ])
})

test('browser click targets one selected visible control', async () => {
  const { actions, calls } = fixturePage([{ id: 3, label: 'Continue', role: 'button', sensitive: false }])

  await actions.click({ id: 3, label: 'Continue', role: 'button' })

  assert.deepEqual(calls, [
    { kind: 'click', value: { id: 3, label: 'Continue', role: 'button' } },
  ])
})

test('browser text entry only targets a fresh non-credential text field and never submits it', async () => {
  const { actions, calls } = fixturePage([{ id: 0, label: 'Search', role: 'text', sensitive: false }])
  await actions.type({ id: 0, label: 'Search', role: 'text' }, 'local fixture')

  assert.deepEqual(calls.map(call => call.kind), ['focus', 'type'])
  assert.equal(calls[1]?.value, 'local fixture')
  assert.equal(calls.some(call => call.kind === 'click'), false)
})

test('browser action rejects stale, sensitive, wrong-role, multiline and oversized requests before input', async () => {
  const { actions, calls } = fixturePage([
    { id: 0, label: 'Search', role: 'text', sensitive: false },
    { id: 1, label: 'Password', role: 'text', sensitive: true },
  ])

  await assert.rejects(actions.type({ id: 1, label: 'Password', role: 'text' }, 'secret'), /invalid browser control/i)
  await assert.rejects(actions.type({ id: 0, label: 'Search', role: 'text' }, 'first\nsecond'), /single line|control/i)
  await assert.rejects(actions.type({ id: 0, label: 'Search', role: 'text' }, 'x'.repeat(2049)), /2048|too long/i)
  await assert.rejects(actions.click({ id: 0, label: 'Search', role: 'text' }), /text field|clickable/i)
  await assert.rejects(actions.click({ id: 2, label: 'Stale button', role: 'button' }), /changed|stale/i)
  assert.deepEqual(calls, [])
})

test('browser scroll accepts only one bounded direction at a time', async () => {
  const { actions, calls } = fixturePage([])
  await actions.scroll('down')
  await assert.rejects(actions.scroll('both' as never), /direction/i)

  assert.deepEqual(calls, [{ kind: 'scroll', value: 'down' }])
})
