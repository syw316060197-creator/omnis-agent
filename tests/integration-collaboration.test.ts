import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.js'
import type { Bootstrap, Session, SessionDetail, Turn, UsageSummary, Workspace } from '../src/shared/types.js'
import type { CollaborationDetail } from '../src/shared/collaboration.js'
import type { ModelConfiguration } from '../src/shared/model-config.js'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'omnis-collaboration-http-'))
  const project = join(root, 'project')
  await mkdir(project)
  await writeFile(join(project, 'README.txt'), 'The project uses a durable queue.\n')
  const app = await startServer({ dataDir: join(root, 'data'), port: 0 })
  const login = await fetch(app.url + '/api/auth', {
    method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: app.token }),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  const request = (path: string, method = 'GET', body?: unknown, origin = app.url) => fetch(app.url + '/api' + path, {
    method, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await request(path, method, body)
    const result = await response.json()
    assert.ok(response.ok, `${method} ${path} returned ${response.status}: ${JSON.stringify(result)}`)
    return result as T
  }
  const workspace = await api<Workspace>('/workspaces', 'POST', { name: 'HTTP regression fixture', path: project })
  const session = await api<Session>('/sessions', 'POST', { workspaceId: workspace.id, engineId: 'local' })
  return { root, project, app, request, api, workspace, session, close: async () => {
    await app.close()
    await rm(root, { recursive: true, force: true })
  } }
}

async function settle(f: Awaited<ReturnType<typeof fixture>>, turnId: string): Promise<SessionDetail> {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const detail = await f.api<SessionDetail>(`/sessions/${f.session.id}`)
    const turn = detail.turns.find(row => row.id === turnId)
    if (turn && !['queued', 'running'].includes(turn.status)) return detail
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.fail('HTTP collaboration did not settle within the fixture deadline')
}

test('HTTP validates collaboration identity before admitting incompatible or malformed requests', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    const submit = (extra: Record<string, unknown>) => f.request(`/sessions/${f.session.id}/turns`, 'POST', {
      prompt: 'Inspect this temporary fixture', engineId: 'local', taskKind: 'diagnostic', clientRequestId: 'validation', ...extra,
    })
    for (const collaboration of ['true', 1, null, {}, []]) {
      assert.equal((await submit({ collaboration })).status, 400, `must reject ${JSON.stringify(collaboration)}`)
    }
    assert.equal((await submit({ collaboration: true })).status, 422)
    assert.equal((await submit({ taskKind: 'analysis' })).status, 422, 'local diagnostics do not support project analysis')
    const accepted = await submit({ collaboration: false })
    assert.equal(accepted.status, 202)
    const turn = await accepted.json() as Turn
    const duplicate = await submit({})
    assert.equal(duplicate.status, 202)
    assert.equal((await duplicate.json() as Turn).id, turn.id, 'absent and false normalize to the same request')
    assert.equal((await f.request(`/turns/${turn.id}/collaboration`)).status, 404)
    assert.equal((await fetch(`${f.app.url}/api/turns/${turn.id}/collaboration`)).status, 401)
    assert.equal((await submit({ collaboration: true, taskKind: 'analysis', engineId: 'openai' })).status, 409, 'changed collaboration identity cannot reuse a request ID')
    assert.equal((await f.request(`/sessions/${f.session.id}/turns`, 'POST', {
      prompt: 'Blocked origin', clientRequestId: 'origin', collaboration: true, taskKind: 'analysis', engineId: 'openai',
    }, 'https://foreign.invalid')).status, 403)
  } finally { await f.close() }
})

test('child routing stays scoped to analysis and participates in request identity', async () => {
  const f = await fixture(), model = await modelFixture()
  try {
    await configure(f, model)
    const path = `/sessions/${f.session.id}/turns`
    const payload = { prompt: 'Review with routed children', engineId: 'openai', taskKind: 'analysis', collaboration: true, childEngineId: 'openai', childModel: 'review-mini', clientRequestId: 'routed' }
    assert.equal((await f.request(path, 'POST', { ...payload, collaboration: false })).status, 422)
    assert.equal((await f.request(path, 'POST', { ...payload, childEngineId: 'local' })).status, 400)
    assert.equal((await f.request(path, 'POST', { ...payload, childModel: 'bad model' })).status, 400)
    assert.equal((await f.request(path, 'POST', { taskKind: 'coding', engineId: 'codex', collaboration: true, prompt: 'test', clientRequestId: 'no-git' })).status, 422)
    const turn = await f.api<Turn>(path, 'POST', payload)
    assert.equal((await f.request(path, 'POST', { ...payload, childModel: 'other' })).status, 409)
    const detail = await settle(f, turn.id)
    assert.equal(detail.turns[0].status, 'completed')
    assert.equal(detail.turns[0].childModel, 'review-mini')
    assert.equal(model.calls.length, 6)
    for (const call of model.calls) assert.equal(call.model, call.stage === 'OMNIS_COLLABORATION_CHILD' ? 'review-mini' : 'fixture-analysis')
  } finally { await f.close(); await model.close() }
})

test('memory queries are workspace scoped and automation settings require pairing', async () => {
  const f = await fixture()
  try {
    for (const title of ['SQLite transactions', 'Email notices']) await f.api('/memories', 'POST', { title, content: title, sessionId: f.session.id })
    const rows = await f.api<{title:string}[]>(`/memories?workspaceId=${f.workspace.id}&q=sqlite`)
    assert.deepEqual(rows.map(row => row.title), ['SQLite transactions'])
    assert.equal((await f.request('/memories?q=abc')).status, 400)
    for (const path of ['/schedules','/managed-mcp']) {
      assert.equal((await fetch(f.app.url + '/api' + path)).status, 401)
      assert.deepEqual(await f.api(path), [])
    }
    const schedule = await f.api<{id:string}>('/schedules', 'POST', { sessionId:f.session.id, title:'Check project', engineId:'', taskKind:'reminder', prompt:'Check', mode:'once', startAt:new Date(Date.now()+3600000).toISOString(), maxRuns:1 })
    assert.equal((await f.api<{enabled:boolean}>(`/schedules/${schedule.id}`, 'PATCH', { enabled:false })).enabled, false)
    await f.api(`/schedules/${schedule.id}`, 'DELETE')
    assert.deepEqual(await f.api('/schedules'), [])
    const entry = await f.api<{id:string;enabled:boolean}>('/managed-mcp', 'POST', { name:'fixture', command:process.execPath, args:['--version'] })
    assert.equal(entry.enabled, false)
    await f.api(`/managed-mcp/${entry.id}`, 'DELETE')
    assert.deepEqual(await f.api('/managed-mcp'), [])
  } finally { await f.close() }
})

test('nested analysis shares a single queue slot, persists redacted evidence and honors role routing', async () => {
  const f = await fixture(), model = await modelFixture()
  try {
    await configure(f, model)
    const path = `/sessions/${f.session.id}/turns`
    const payload = { prompt:'nested-review', engineId:'openai', taskKind:'analysis', collaboration:true, nestedAnalysis:true, clientRequestId:'nested' }
    assert.equal((await f.request(path, 'POST', { ...payload, nestedAnalysis:1 })).status, 400)
    await f.api('/model-config', 'PATCH', { childAnalysisModel:'role-reviewer' })
    const turn = await f.api<Turn>(path, 'POST', payload)
    assert.equal((await f.request(path, 'POST', { ...payload, nestedAnalysis:false })).status, 409)
    const session = await settle(f, turn.id)
    assert.equal(session.turns[0].status, 'completed', session.turns[0].error ?? '')
    assert.equal(session.messages.length, 2)
    const detail = await f.api<CollaborationDetail>(`/turns/${turn.id}/collaboration`)
    assert.equal(detail.stages.filter(row => row.delegation?.status === 'completed').length, 2)
    assert.ok(!JSON.stringify(detail).includes('dummy-only-collaboration-key'))
    assert.equal(model.calls.filter(call => call.model === 'role-reviewer').length, 6)
    assert.equal(session.turns[0].usage.inputTokens, 80)
  } finally { await f.close(); await model.close() }
})

async function modelFixture() {
  const calls: { stage: string; model: string; toolNames: string[]; messages: Record<string, any>[] }[] = []
  const held = new Set<ServerResponse>()
  let heldStarted: (() => void) | undefined
  const started = new Promise<void>(resolve => { heldStarted = resolve })
  async function respond(request: IncomingMessage, response: ServerResponse) {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw)
    const messages = body.messages as Record<string, any>[]
    const prompt = messages.filter(message => message.role === 'user').at(-1)?.content as string
    const stage = Array.isArray(prompt) ? 'IMAGE' : prompt.split('\n')[0]
    calls.push({ stage, model: body.model, messages, toolNames: (body.tools ?? []).map((tool: any) => tool.function.name).sort() })
    if (stage === 'OMNIS_COLLABORATION_PLAN' && prompt.includes('hold-plan')) {
      held.add(response)
      response.on('close', () => held.delete(response))
      heldStarted?.()
      return
    }
    let message: Record<string, unknown>, finish = 'stop'
    if (stage === 'IMAGE') {
      message = { role: 'assistant', content: 'Image received' }
    } else if (stage === 'OMNIS_COLLABORATION_PLAN') {
      message = { role: 'assistant', content: prompt.includes('malformed-plan') ? '{"tasks":[{"title":"Unexpected","prompt":"Inspect","engine":"override"}]}' : JSON.stringify({ tasks: [
        { title: 'Read project notes', prompt: 'Inspect README.txt and report what it says.' },
        { title: 'Review queue evidence', prompt: 'Read README.txt and assess its queue statement.' },
      ] }) }
    } else if (stage === 'OMNIS_DIRECT_ANALYSIS' && prompt.includes('nested-review')) {
      message = { role: 'assistant', content: JSON.stringify({ question: 'Which queue does README.txt describe?' }) }
    } else if (stage === 'OMNIS_COLLABORATION_SYNTHESIS') {
      message = { role: 'assistant', content: 'Integrated answer from the two child findings.' }
    } else if (!messages.some(message => message.role === 'tool')) {
      finish = 'tool_calls'
      message = { role: 'assistant', content: null, tool_calls: [{ id: 'read-project', type: 'function', function: { name: 'project_read', arguments: '{"path":"README.txt"}' } }] }
    } else {
      const result = messages.findLast(message => message.role === 'tool')!.content
      assert.match(result, /durable queue/)
      message = { role: 'assistant', content: 'The project notes describe a durable queue. dummy-only-collaboration-key' }
    }
    const usage = { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } }
    if (body.stream && finish === 'stop') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: message.content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`)
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message, finish_reason: finish }], usage }))
    }
  }
  const server = createServer((request, response) => { void respond(request, response).catch(error => {
    response.writeHead(500, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: error.message }))
  }) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  return { baseUrl, calls, started, close: async () => {
    for (const response of held) response.destroy()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  } }
}

async function configure(f: Awaited<ReturnType<typeof fixture>>, model: Awaited<ReturnType<typeof modelFixture>>) {
  const config = await f.api<ModelConfiguration>('/model-config/profiles', 'POST', {
    name: 'Local regression substitute', baseUrl: model.baseUrl, apiKey: 'dummy-only-collaboration-key', model: 'fixture-analysis',
  })
  await f.api('/model-config', 'PATCH', { activeProfileId: config.profiles.find(profile => profile.name === 'Local regression substitute')!.id })
  await f.api('/settings', 'PATCH', { maxParallel: 1 })
}

test('multimodal HTTP submissions carry the image into the model once without tools or accidental replays', async () => {
  const f = await fixture(), model = await modelFixture()
  try {
    await configure(f, model)
    const image = { kind: 'image', name: 'pixel.png', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
    const route = `/sessions/${f.session.id}/turns`
    const body = { prompt: 'Describe image', attachments: [image], engineId: 'openai', taskKind: 'conversation', clientRequestId: 'vision-one' }
    const turn = await f.api<Turn>(route, 'POST', body)
    const detail = await settle(f, turn.id)
    assert.equal(detail.turns[0].status, 'completed', detail.turns[0].error ?? '')
    assert.equal((await f.api<Turn>(route, 'POST', body)).id, turn.id)
    assert.equal((await f.request(route, 'POST', { ...body, attachments: [] })).status, 409)
    assert.equal(model.calls.length, 1)
    assert.deepEqual(model.calls[0].toolNames, [])
    assert.equal(model.calls[0].messages.at(-1)?.content[1].image_url.url, 'data:image/png;base64,' + image.data)
    assert.equal((await f.request(route, 'POST', { ...body, clientRequestId: 'bad', taskKind: 'analysis' })).status, 422)
  } finally { await f.close(); await model.close() }
})

test('HTTP collaboration completes with one slot, bounded project tools and parent-only transcript and usage', { timeout: 30000 }, async () => {
  const f = await fixture(), model = await modelFixture()
  const controller = new AbortController()
  let eventRead: Promise<void> | undefined
  try {
    await configure(f, model)
    const bootstrap = await f.api<Bootstrap>('/bootstrap')
    assert.equal(bootstrap.engines.find(engine => engine.id === 'openai')?.capabilities.projectRead, true)
    let events = ''
    const stream = await f.request('/events')
    const reader = stream.body!.getReader()
    controller.signal.addEventListener('abort', () => { void reader.cancel() }, { once: true })
    eventRead = (async () => { while (true) { const part = await reader.read(); if (part.done) break; events += new TextDecoder().decode(part.value) } })()
    const payload = { prompt: 'Review this project using two bounded subanalyses', engineId: 'openai', taskKind: 'analysis', collaboration: true, clientRequestId: 'collaboration-once' }
    const submitted = await f.api<Turn>(`/sessions/${f.session.id}/turns`, 'POST', payload)
    assert.equal(submitted.collaboration, true)
    assert.equal((await f.api<Turn>(`/sessions/${f.session.id}/turns`, 'POST', payload)).id, submitted.id)
    assert.equal((await f.request(`/sessions/${f.session.id}/turns`, 'POST', { ...payload, collaboration: false })).status, 409)
    const detail = await settle(f, submitted.id)
    assert.equal(detail.turns.find(turn => turn.id === submitted.id)!.status, 'completed')
    assert.equal(detail.turns.length, 1)
    assert.deepEqual(detail.messages.map(message => message.role), ['user', 'assistant'])
    assert.equal(detail.messages[1].content, 'Integrated answer from the two child findings.')
    const collaboration = await f.api<CollaborationDetail>(`/turns/${submitted.id}/collaboration`)
    assert.equal(collaboration.phase, 'completed')
    assert.deepEqual(collaboration.stages.map(stage => stage.kind).sort(), ['child', 'child', 'plan', 'synthesis'])
    assert.ok(collaboration.stages.every(stage => stage.status === 'completed'))
    assert.equal(collaboration.stages.filter(stage => stage.kind === 'child').length, 2)
    assert.ok(collaboration.stages.filter(stage => stage.kind === 'child').every(stage => /durable queue/.test(stage.result)))
    assert.equal(JSON.stringify(collaboration).includes('dummy-only-collaboration-key'), false)
    assert.equal(model.calls.length, 6)
    for (const call of model.calls) {
      assert.equal(call.model, 'fixture-analysis')
      assert.deepEqual(call.toolNames, ['project_diff', 'project_list', 'project_read', 'project_search'])
    }
    const summary = await f.api<UsageSummary>(`/workspaces/${f.workspace.id}/usage?sessionId=${f.session.id}&turnId=${submitted.id}`)
    assert.equal(summary.turn!.turns, 1)
    assert.equal(summary.turn!.inputTokens, 60)
    assert.equal(summary.turn!.outputTokens, 6)
    assert.equal(summary.turn!.costUsd, null)
    controller.abort()
    await eventRead
    assert.match(events, /collaboration.updated/)
    const deltas = events.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).filter(event => event.type === 'message.delta')
    assert.ok(deltas.length > 0)
    assert.ok(deltas.every(event => event.payload.turnId === submitted.id))
    assert.equal(deltas.map(event => event.payload.content).join(''), 'Integrated answer from the two child findings.')
    assert.equal(await readFile(join(f.project, 'README.txt'), 'utf8'), 'The project uses a durable queue.\n')
    const ordinary = await f.api<Turn>(`/sessions/${f.session.id}/turns`, 'POST', { prompt: 'Read project notes in a single analysis', taskKind: 'analysis', engineId: 'openai', clientRequestId: 'ordinary-analysis' })
    assert.equal((await settle(f, ordinary.id)).turns.find(turn => turn.id === ordinary.id)!.status, 'completed')
    assert.equal((await f.request(`/turns/${ordinary.id}/collaboration`)).status, 404)
  } finally {
    controller.abort()
    await eventRead?.catch(() => {})
    await f.close()
    await model.close()
  }
})

test('HTTP cancellation and retry preserve collaboration identity and reject late synthesis', { timeout: 30000 }, async () => {
  const f = await fixture(), model = await modelFixture()
  try {
    await configure(f, model)
    const submitted = await f.api<Turn>(`/sessions/${f.session.id}/turns`, 'POST', { prompt: 'hold-plan until cancelled', taskKind: 'analysis', collaboration: true, engineId: 'openai', clientRequestId: 'cancel-collaboration' })
    await Promise.race([model.started, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('Planner never started')), 5000); timer.unref() })])
    assert.equal((await f.api<Turn>(`/turns/${submitted.id}/cancel`, 'POST')).status, 'cancelled')
    const cancelled = await f.api<CollaborationDetail>(`/turns/${submitted.id}/collaboration`)
    assert.equal(cancelled.phase, 'cancelled')
    assert.ok(cancelled.stages.every(stage => !['queued', 'running'].includes(stage.status)))
    assert.equal((await f.api<SessionDetail>(`/sessions/${f.session.id}`)).messages.filter(message => message.role === 'assistant').length, 0)
    const retry = await f.api<Turn>(`/turns/${submitted.id}/retry`, 'POST', { clientRequestId: 'retry-collaboration' })
    assert.notEqual(retry.id, submitted.id)
    assert.equal(retry.taskKind, 'analysis')
    assert.equal(retry.collaboration, true)
    assert.equal((await f.api<Turn>(`/turns/${retry.id}/cancel`, 'POST')).status, 'cancelled')
    assert.equal(model.calls.filter(call => call.stage === 'OMNIS_COLLABORATION_SYNTHESIS').length, 0)
  } finally { await f.close(); await model.close() }
})

test('malformed planner output fails the parent without admitting children or a public answer', { timeout: 30000 }, async () => {
  const f = await fixture(), model = await modelFixture()
  try {
    await configure(f, model)
    const submitted = await f.api<Turn>(`/sessions/${f.session.id}/turns`, 'POST', { prompt: 'malformed-plan regression', taskKind: 'analysis', collaboration: true, engineId: 'openai', clientRequestId: 'bad-planner' })
    const detail = await settle(f, submitted.id)
    assert.equal(detail.turns[0].status, 'failed')
    assert.equal(detail.messages.filter(message => message.role === 'assistant').length, 0)
    const collaboration = await f.api<CollaborationDetail>(`/turns/${submitted.id}/collaboration`)
    assert.equal(collaboration.phase, 'failed')
    assert.equal(collaboration.stages.length, 1)
    assert.equal(model.calls.length, 1)
  } finally { await f.close(); await model.close() }
})
