import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import { startServer } from '../src/server/server.js'

test('structured completion criteria remain bound to a turn and its retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-acceptance-retry-'))
  const db = new Repository(join(root, 'state.sqlite'))
  try {
    const workspace = db.createWorkspace('Temporary', root, false)
    const session = db.createSession(workspace.id, 'Acceptance retry', 'local')
    const criteria = { text: 'Produce the summary.', requiredFiles: ['summary.md'] }
    const enqueue = (...args: any[]) => (db.enqueue as (...values: any[]) => ReturnType<Repository['getTurn']>)(...args)
    const original = enqueue(session.id, 'Summarize the source.', 'local', 'acceptance-original', 600, undefined, 'diagnostic', false, undefined, undefined, false, undefined, undefined, criteria)
    assert.deepEqual(original.completionCriteria, criteria)
    assert.throws(() => db.setAcceptance(original.id, 'accepted', null, [{ path: 'summary.md', status: 'present' }]), /finished/i)
    db.claimNext()
    assert.throws(() => db.setAcceptance(original.id, 'accepted', null, [{ path: 'summary.md', status: 'present' }]), /finished/i)
    db.finish(original.id, 'failed', '', undefined, 'first attempt failed')
    const retry = db.retry(original.id, 'acceptance-retry')
    assert.deepEqual(retry.completionCriteria, criteria)
    assert.equal(retry.prompt, original.prompt, 'criteria must remain structured rather than being appended into the stored prompt again')
    assert.deepEqual(retry.acceptance.fileChecks, [{ path: 'summary.md', status: 'unchecked' }])
  } finally { db.close(); await rm(root, { recursive: true, force: true }) }
})

test('cancelling a queued task checks files in the original workspace without running an engine', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-acceptance-cancel-'))
  const db = new Repository(join(root, 'state.sqlite'))
  const scheduler = new Scheduler(db, new Map())
  try {
    const workspace = db.createWorkspace('Cancelled', root, false)
    const session = db.createSession(workspace.id, 'Queued', 'local')
    const turn = db.enqueue(session.id, 'Inspect', 'local', 'check-cancelled', 600, undefined, 'diagnostic', false, undefined, undefined, false, undefined, undefined, { text: '', requiredFiles: ['report.md'] })
    const cancelled = await scheduler.cancel(turn.id)
    assert.equal(cancelled.status, 'cancelled')
    assert.deepEqual(cancelled.acceptance?.fileChecks, [{ path: 'report.md', status: 'missing' }])
  } finally { await scheduler.close(); db.close(); await rm(root, { recursive: true, force: true }) }
})

test('acceptance is separate from execution, checks required files on the server, and is idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-acceptance-route-'))
  const project = join(root, 'project'), outside = join(root, 'outside')
  await mkdir(project); await mkdir(outside); await mkdir(join(project, 'folder'))
  await writeFile(join(project, 'present.txt'), 'exists')
  await writeFile(join(outside, 'secret.txt'), 'outside')
  await symlink(outside, join(project, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  const app = await startServer({ dataDir: join(root, 'data'), port: 0, host: '127.0.0.1' })
  let cookie = ''
  async function request(path: string, method = 'GET', body?: unknown) {
    return fetch(app.url + path, { method, headers: { Cookie: cookie, Origin: app.url, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
  }
  try {
    const auth = await request('/api/auth', 'POST', { token: app.token })
    cookie = auth.headers.get('set-cookie')!.split(';')[0]
    const workspace = await (await request('/api/workspaces', 'POST', { name: 'Acceptance', path: project })).json() as { id: string }
    const session = await (await request('/api/sessions', 'POST', { workspaceId: workspace.id, title: 'Acceptance', engineId: 'local' })).json() as { id: string }
    const criteria = { text: 'Produce the requested file.', requiredFiles: ['present.txt', 'missing.txt', 'escape/secret.txt', 'escape/missing.txt', 'folder'] }
    const submitted = await request(`/api/sessions/${session.id}/turns`, 'POST', { prompt: 'Inspect this workspace.', clientRequestId: 'acceptance-main', taskKind: 'diagnostic', completionCriteria: criteria })
    assert.equal(submitted.status, 202)
    const turn = await submitted.json() as { id: string; completionCriteria: unknown }
    assert.deepEqual(turn.completionCriteria, criteria)
    let detail: any
    for (let i = 0; i < 200; i++) {
      detail = await (await request(`/api/sessions/${session.id}`)).json()
      const current = detail.turns.find((item: any) => item.id === turn.id)
      if (current?.status === 'completed') break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(detail.turns.find((item: any) => item.id === turn.id)?.status, 'completed')
    const attempt = await request(`/api/turns/${turn.id}/acceptance`, 'POST', { status: 'accepted', note: 'Reviewed.' })
    assert.equal(attempt.status, 409, 'missing or escaped required files must prevent passing the task')
    const pending = await attempt.json() as { status: string; acceptance: { status: string; fileChecks: { path: string; status: string }[] } }
    assert.equal(pending.status, 'completed', 'acceptance must not rewrite execution status')
    assert.equal(pending.acceptance.status, 'pending')
    assert.deepEqual(pending.acceptance.fileChecks, [
      { path: 'present.txt', status: 'present' },
      { path: 'missing.txt', status: 'missing' },
      { path: 'escape/secret.txt', status: 'unsafe' },
      { path: 'escape/missing.txt', status: 'unsafe' },
      { path: 'folder', status: 'not-file' },
    ])
    const forged = await request(`/api/turns/${turn.id}/acceptance`, 'POST', { status: 'accepted', note: 'Reviewed.', fileChecks: [{ path: 'missing.txt', status: 'present' }] })
    assert.equal(forged.status, 400, 'the client must not submit file verification results')
    await writeFile(join(project, 'missing.txt'), 'created after initial check')
    await rm(join(project, 'escape'), { recursive: true, force: true })
    await mkdir(join(project, 'escape'))
    await writeFile(join(project, 'escape', 'secret.txt'), 'created inside workspace')
    await writeFile(join(project, 'escape', 'missing.txt'), 'created inside workspace')
    await rm(join(project, 'folder'), { recursive: true, force: true })
    await writeFile(join(project, 'folder'), 'now a regular file')
    const checked = await request(`/api/turns/${turn.id}/acceptance/check`, 'POST', {})
    assert.equal(checked.status, 200)
    const checkedTurn = await checked.json() as { acceptance: { fileChecks: { path: string; status: string }[] } }
    assert.ok(checkedTurn.acceptance.fileChecks.every(item => item.status === 'present'), JSON.stringify(checkedTurn.acceptance.fileChecks))
    const acceptedResponse = await request(`/api/turns/${turn.id}/acceptance`, 'POST', { status: 'accepted', note: 'Reviewed.' })
    assert.equal(acceptedResponse.status, 200)
    const accepted = await acceptedResponse.json() as { status: string; acceptance: { status: string; note: string; updatedAt: string } }
    assert.equal(accepted.acceptance.status, 'accepted')
    assert.equal(accepted.acceptance.note, 'Reviewed.')
    assert.equal(accepted.status, 'completed')
    const duplicate = await request(`/api/turns/${turn.id}/acceptance`, 'POST', { status: 'accepted', note: 'Reviewed.' })
    assert.equal((await duplicate.json() as typeof accepted).acceptance.updatedAt, accepted.acceptance.updatedAt, 'repeating the same acceptance must not produce another decision update')
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

test('acceptance rejects unsafe criteria and cannot run until a turn has finished', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-acceptance-validation-'))
  const project = join(root, 'project')
  await mkdir(project)
  const app = await startServer({ dataDir: join(root, 'data'), port: 0, host: '127.0.0.1' })
  let cookie = ''
  async function request(path: string, method = 'GET', body?: unknown) {
    return fetch(app.url + path, { method, headers: { Cookie: cookie, Origin: app.url, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
  }
  try {
    const auth = await request('/api/auth', 'POST', { token: app.token })
    cookie = auth.headers.get('set-cookie')!.split(';')[0]
    const workspace = await (await request('/api/workspaces', 'POST', { name: 'Validation', path: project })).json() as { id: string }
    const session = await (await request('/api/sessions', 'POST', { workspaceId: workspace.id, title: 'Validation', engineId: 'local' })).json() as { id: string }
    for (const [index, requiredFiles] of [
      ['../outside.txt'],
      ['/outside.txt'],
      ['C:\\outside.txt'],
      Array.from({ length: 21 }, (_, file) => `file-${file}.txt`),
    ].entries()) {
      const response = await request(`/api/sessions/${session.id}/turns`, 'POST', { prompt: 'Do a diagnostic.', clientRequestId: `unsafe-${index}`, taskKind: 'diagnostic', completionCriteria: { text: 'Check result', requiredFiles } })
      assert.equal(response.status, 400, `unsafe criteria case ${index} must be rejected`)
    }
    const empty = await request(`/api/sessions/${session.id}/turns`, 'POST', { prompt: 'Inspect', clientRequestId: 'empty-criteria', taskKind: 'diagnostic', completionCriteria: { text: '   ', requiredFiles: [] } })
    assert.equal(empty.status, 400)
    const tooLong = await request(`/api/sessions/${session.id}/turns`, 'POST', { prompt: 'Do a diagnostic.', clientRequestId: 'too-long-criteria', taskKind: 'diagnostic', completionCriteria: { text: 'x'.repeat(4001), requiredFiles: [] } })
    assert.equal(tooLong.status, 400)
    const duplicatePaths = await request(`/api/sessions/${session.id}/turns`, 'POST', { prompt: 'Do a diagnostic.', clientRequestId: 'duplicate-criteria', taskKind: 'diagnostic', completionCriteria: { text: '', requiredFiles: ['same.txt', 'same.txt'] } })
    assert.equal(duplicatePaths.status, 400)
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})
