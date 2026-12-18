import assert from 'node:assert/strict'
import test from 'node:test'
import { DesktopWindowRegistry, WindowsDesktopAutomation, type WindowsAutomationRequest, type WindowsAutomationRunner } from '../src/desktop/windows-automation.js'
import type { DesktopControlRef, DesktopWindowTarget } from '../src/shared/types.js'

const window: DesktopWindowTarget = { id: '42:4096', title: 'Fixture Window', processName: 'fixture' }
const field: DesktopControlRef = { id: 0, label: 'Fixture search', role: 'text' }

function fixture(confirmed: boolean) {
  const requests: WindowsAutomationRequest[] = []
  const confirmations: string[] = []
  const runner: WindowsAutomationRunner = {
    run: async request => {
      requests.push(request)
      if (request.action === 'windows') return [window, { id: '2:8192', title: '   ', processName: 'hidden' }]
      const controls = [
        field,
        { id: 4, label: 'Open fixture', role: 'button' },
        { id: 1, label: 'Password', role: 'text', sensitive: true },
        { id: 2, label: 'Scroll container', role: 'scroll' },
      ]
      if (request.action === 'controls') return controls
      if (request.action === 'snapshot') return { target: window, controls }
      return { ok: true }
    },
  }
  const automation = new WindowsDesktopAutomation(runner, async detail => { confirmations.push(detail); return confirmed })
  return { automation, requests, confirmations }
}

test('window picker returns only bounded, titled Windows targets', async () => {
  const { automation } = fixture(true)
  assert.deepEqual(await automation.windows(), [window])
})

test('main-process window registry hides native handles and expires selections on refresh', () => {
  let sequence = 0
  const registry = new DesktopWindowRegistry(() => 'opaque-' + ++sequence)
  const [selected] = registry.publish([window])

  assert.deepEqual(selected, { id: 'opaque-1', title: 'Fixture Window', processName: 'fixture' })
  assert.deepEqual(registry.resolve(selected!), window)
  assert.throws(() => registry.resolve({ ...selected!, processName: 'different-process' }), /current desktop window/i)
  registry.publish([{ ...window, title: 'Renamed Fixture' }])
  assert.throws(() => registry.resolve(selected!), /current desktop window/i)
})

test('UI Automation exposes safe controls without reading password fields', async () => {
  const { automation, requests } = fixture(true)
  assert.deepEqual(await automation.controls(window), [field, { id: 4, label: 'Open fixture', role: 'button' }, { id: 2, label: 'Scroll container', role: 'scroll' }])
  assert.deepEqual(requests[0], { action: 'controls', target: window })
})

test('desktop click requires local confirmation before invoking the selected window control', async () => {
  const accepted = fixture(true)
  await accepted.automation.click(window, { id: 4, label: 'Open fixture', role: 'button' })
  assert.equal(accepted.confirmations.length, 1)
  assert.equal(accepted.requests.at(-1)?.action, 'click')
  assert.deepEqual(accepted.requests.at(-1)?.control, { id: 4, label: 'Open fixture', role: 'button' })

  const rejected = fixture(false)
  await assert.rejects(rejected.automation.click(window, { id: 4, label: 'Open fixture', role: 'button' }), /取消/i)
  assert.equal(rejected.requests.some(request => request.action === 'click'), false)
})

test('desktop typing confirms the literal text and refuses credential-looking or unbounded input', async () => {
  const accepted = fixture(true)
  await accepted.automation.type(window, field, 'fixture only')
  assert.match(accepted.confirmations[0]!, /fixture only/)
  assert.equal(accepted.requests.at(-1)?.action, 'type')
  assert.equal(accepted.requests.at(-1)?.text, 'fixture only')
  await assert.rejects(accepted.automation.type(window, { id: 1, label: 'Password', role: 'text' }, 'private'), /safe desktop control/i)
  await assert.rejects(accepted.automation.type(window, field, 'a'.repeat(2049)), /2048|too long/i)
  await assert.rejects(accepted.automation.type(window, field, 'first\nsecond'), /single line/i)
})

test('desktop scrolling targets one selected scroll region and is locally confirmed', async () => {
  const { automation, requests, confirmations } = fixture(true)
  await automation.scroll(window, { id: 2, label: 'Scroll container', role: 'scroll' }, 'down')
  assert.equal(confirmations.length, 1)
  assert.deepEqual(requests.at(-1), { action: 'scroll', target: window, control: { id: 2, label: 'Scroll container', role: 'scroll' }, direction: 'down' })
  await assert.rejects(automation.scroll(window, field, 'sideways' as never), /scroll control/i)
})

test('a window that changes while its native confirmation is open receives no action', async () => {
  const requests: WindowsAutomationRequest[] = []
  let confirmations = 0
  let actionApplied = false
  const runner: WindowsAutomationRunner = {
    run: async request => {
      requests.push(request)
      if (request.action === 'snapshot') return { target: window, controls: [{ id: 4, label: 'Open fixture', role: 'button' }] }
      if (request.action === 'click') throw new Error('The selected window changed while the confirmation was open')
      actionApplied = true
      return { ok: true }
    },
  }
  const automation = new WindowsDesktopAutomation(runner, async () => { confirmations++; return true })

  await assert.rejects(automation.click(window, { id: 4, label: 'Open fixture', role: 'button' }), /changed/i)
  assert.equal(confirmations, 1)
  assert.equal(requests.at(-1)?.action, 'click')
  assert.equal(actionApplied, false)
})
