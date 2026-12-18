import assert from 'node:assert/strict'
import test from 'node:test'
import { DesktopLifecycle, normalizeDesktopPreferences, parseDesktopPreferenceUpdate, readScheduledNotification } from '../src/desktop/lifecycle.js'
import { watchScheduleEvents } from '../src/desktop/schedule-event-feed.js'
import type { DesktopPreferences, DesktopLifecycleEffects, DesktopPreferenceStore } from '../src/desktop/lifecycle.js'

function fixture(initial?: unknown) {
  let stored: unknown = initial
  const calls: string[] = []
  const store: DesktopPreferenceStore = {
    load: async () => stored,
    save: async value => { stored = structuredClone(value); calls.push('save') },
  }
  const effects: DesktopLifecycleEffects = {
    setLaunchAtLogin: enabled => calls.push(`login:${enabled}`),
    setTrayEnabled: enabled => calls.push(`tray:${enabled}`),
    setNotifications: enabled => calls.push(`notifications:${enabled}`),
    hideWindow: () => calls.push('hide'),
    showWindow: () => calls.push('show'),
    notify: (title, body) => calls.push(`notify:${title}:${body}`),
    quit: () => calls.push('quit'),
  }
  return { lifecycle: new DesktopLifecycle(store, effects), calls, effects, get stored() { return stored } }
}

test('desktop preferences default to off and ignore malformed persisted opt-ins', () => {
  assert.deepEqual(normalizeDesktopPreferences({ closeToTray: 'yes', launchAtLogin: true }), {
    closeToTray: false,
    launchAtLogin: true,
    notifications: false,
  })
  assert.deepEqual(normalizeDesktopPreferences(undefined), {
    closeToTray: false,
    launchAtLogin: false,
    notifications: false,
  })
})

test('closing hides only after tray opt-in, while explicit exit always quits', async () => {
  const baseline = fixture()
  await baseline.lifecycle.initialize()
  assert.equal(baseline.lifecycle.closeWindow(), 'quit')
  assert.deepEqual(baseline.calls, [])

  const optedIn = fixture({ closeToTray: true, launchAtLogin: false, notifications: false })
  await optedIn.lifecycle.initialize()
  optedIn.calls.length = 0
  assert.equal(optedIn.lifecycle.closeWindow(), 'hidden')
  optedIn.lifecycle.showWindow()
  await optedIn.lifecycle.explicitExit()
  assert.deepEqual(optedIn.calls, ['hide', 'show', 'tray:false', 'quit'])
})

test('saving opt-ins applies only changed native settings after persistence succeeds', async () => {
  const fixtureState = fixture()
  await fixtureState.lifecycle.initialize()
  await fixtureState.lifecycle.update({ closeToTray: true, launchAtLogin: true, notifications: true })
  assert.deepEqual(fixtureState.calls, ['save', 'tray:true', 'login:true', 'notifications:true'])
  assert.deepEqual(fixtureState.stored, { closeToTray: true, launchAtLogin: true, notifications: true })
})

test('failed native setting application rolls back saved preferences and in-memory state', async () => {
  const fixtureState = fixture()
  await fixtureState.lifecycle.initialize()
  fixtureState.effects.setTrayEnabled = () => { throw new Error('tray fixture failed') }
  await assert.rejects(fixtureState.lifecycle.update({ closeToTray: true }), /tray fixture failed/)
  assert.deepEqual(fixtureState.lifecycle.getPreferences(), { closeToTray: false, launchAtLogin: false, notifications: false })
  assert.deepEqual(fixtureState.stored, { closeToTray: false, launchAtLogin: false, notifications: false })
})

test('preference updates reject unsupported or non-boolean values before native changes', () => {
  assert.deepEqual(parseDesktopPreferenceUpdate({ notifications: true }), { notifications: true })
  assert.throws(() => parseDesktopPreferenceUpdate({ notifications: 'yes' }), /boolean|unsupported|value/i)
  assert.throws(() => parseDesktopPreferenceUpdate({ unknown: true }), /unsupported|value/i)
  assert.throws(() => parseDesktopPreferenceUpdate([]), /object/i)
})

test('native notifications require opt-in and a terminal scheduled turn event', async () => {
  const fixtureState = fixture()
  await fixtureState.lifecycle.initialize()
  const event = { type: 'turn.updated', payload: { clientRequestId: 'schedule:one:2026-12-14T01:00:00.000Z', status: 'completed', prompt: '检查项目状态' } }
  assert.deepEqual(readScheduledNotification(event), { title: '定时任务已完成', body: '打开 OmnisAgent 查看任务结果。' })
  fixtureState.lifecycle.notifyEvent(event)
  assert.equal(fixtureState.calls.some(call => call.startsWith('notify:')), false)
  await fixtureState.lifecycle.update({ notifications: true })
  fixtureState.lifecycle.notifyEvent(event)
  assert.ok(fixtureState.calls.some(call => call === 'notify:定时任务已完成:打开 OmnisAgent 查看任务结果。'))
  assert.equal(readScheduledNotification({ type: 'turn.updated', payload: { clientRequestId: 'manual', status: 'completed' } }), null)
})

test('desktop event feed authenticates locally and does not request replay history', async () => {
  const controller = new AbortController()
  const seen: unknown[] = []
  let requests = 0
  const bytes = new TextEncoder().encode('data: {"id":1,"type":"turn.updated","payload":{"clientRequestId":"schedule:x","status":"completed"},"createdAt":"2026-12-14T00:00:00.000Z"}\n\n')
  const fetcher: typeof fetch = async (input, init) => {
    requests++
    assert.equal(String(input), 'http://127.0.0.1:4318/api/events')
    assert.equal(new Headers(init?.headers).get('cookie'), 'omnis_session=private-fixture')
    assert.equal(new Headers(init?.headers).get('origin'), 'http://127.0.0.1:4318')
    assert.equal(new Headers(init?.headers).has('last-event-id'), false)
    return new Response(new ReadableStream({ start(stream) { stream.enqueue(bytes); stream.close() } }), { headers: { 'Content-Type': 'text/event-stream' } })
  }
  await watchScheduleEvents({ url: 'http://127.0.0.1:4318', cookie: 'omnis_session=private-fixture', signal: controller.signal,
    fetcher, onEvent: event => { seen.push(event); controller.abort() } })
  assert.equal(requests, 1)
  assert.equal(seen.length, 1)
})

test('local reminder and schedule issue notifications show actual text only after opt-in', async () => {
  const state = fixture()
  await state.lifecycle.initialize()
  const event = { type: 'schedule.reminder', payload: { scheduleId: 'plan', occurrenceId: 'schedule:plan:first', title: '喝水', message: '现在喝一杯水', sessionId: '', scheduledFor: '2027-01-01T00:00:00.000Z' } }
  assert.deepEqual(readScheduledNotification(event), { title: '喝水', body: '现在喝一杯水' })
  state.lifecycle.notifyEvent(event)
  assert.equal(state.calls.filter(call => call.startsWith('notify:')).length, 0)
  await state.lifecycle.update({ notifications: true })
  state.lifecycle.notifyEvent(event)
  assert.ok(state.calls.includes('notify:喝水:现在喝一杯水'))
  assert.deepEqual(readScheduledNotification({ ...event, type: 'schedule.issue', payload: { ...event.payload, message: '固定引擎不可用，计划已暂停。' } }), { title: '计划需处理：喝水', body: '固定引擎不可用，计划已暂停。' })
})

test('repeated local and turn events notify once per occurrence without suppressing a distinct make-up', async () => {
  const state = fixture({ notifications: true })
  await state.lifecycle.initialize()
  const event = { type: 'schedule.reminder', payload: { scheduleId: 'plan', occurrenceId: 'schedule:plan:first', title: '喝水', message: '现在喝一杯水' } }
  state.lifecycle.notifyEvent(event); state.lifecycle.notifyEvent(structuredClone(event))
  state.lifecycle.notifyEvent({ ...event, payload: { ...event.payload, occurrenceId: 'schedule:plan:first:make-up' } })
  const model = { type: 'turn.updated', payload: { clientRequestId: 'schedule:model:first', status: 'completed' } }
  state.lifecycle.notifyEvent(model); state.lifecycle.notifyEvent(structuredClone(model))
  assert.equal(state.calls.filter(call => call.startsWith('notify:')).length, 3)
})
