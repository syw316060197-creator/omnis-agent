import test from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { startServer } from '../src/server/server.ts'

test('ordinary submission handles explicit memory and method commands locally, across restart and retry', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-daily-'))
  let app = await startServer({ dataDir, port: 0 }), cookie = ''
  const request = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const response = await fetch(app.url + '/api' + path, { method, headers: { Origin: app.url, Cookie: cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) || undefined })
    if (path === '/auth') cookie = response.headers.get('set-cookie')!.split(';')[0]
    const json: any = await response.json()
    assert.ok(response.ok, path + ' ' + JSON.stringify(json))
    return json
  }
  try {
    await request('/auth', { token: app.token })
    await request('/model-config', { activeProfileId: null }, 'PATCH')
    const project = await request('/workspaces', { name: 'A' }), other = await request('/workspaces', { name: 'B' })
    const session = await request('/sessions', { workspaceId: project.id, engineId: 'openai' }), path = '/sessions/' + session.id
    const command = async (prompt: string, clientRequestId: string) => {
      const turn = await request(path + '/turns', { prompt, clientRequestId, taskKind: 'conversation', delivery: 'answer', attachments: [] })
      assert.ok(turn.localAction)
      for (let i = 0; i < 80; i++) {
        const detail = await request(path), latest = detail.turns.find((t: any) => t.id === turn.id)
        if (latest.status === 'completed') {
          assert.equal(latest.usage.inputTokens, 0)
          return detail.messages.find((m: any) => m.turnId === turn.id && m.role === 'assistant').content
        }
        assert.notEqual(latest.status, 'failed', latest.error)
        await wait(25)
      }
      assert.fail('Local command did not finish')
    }
    const prompt = '记住：周报先列进度，再说明风险。'
    assert.match(await command(prompt, 'pref-1'), /已记住/)
    await command(prompt, 'pref-1')
    assert.equal((await request('/memories?workspaceId=' + project.id)).length, 1)
    assert.equal((await request('/memories?workspaceId=' + other.id)).length, 0)
    assert.match(await command('把这次做法记下来', 'method-1'), /还没有|暂无|没有可/)
    assert.equal((await request('/assets?workspaceId=' + project.id)).length, 0)
    await app.close()
    app = await startServer({ dataDir, port: 0 })
    await request('/auth', { token: app.token })
    assert.match(await command('忘记周报先列进度', 'pref-forget'), /已忘记/)
    assert.equal((await request('/memories?workspaceId=' + project.id))[0]?.lifecycle.status, 'forgotten')
    assert.match(await command('恢复记忆周报先列进度', 'pref-restore'), /已撤回/)
    assert.equal((await request('/memories?workspaceId=' + project.id))[0]?.lifecycle.status, 'active')
  } finally { await app.close(); await rm(dataDir, { recursive: true, force: true }) }
})

test('one generation check, ordinary replies and document collection remain distinct across the HTTP boundary', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-writing-'))
  const calls: { url: string; body: any }[] = []
  const model = 'gpt-6.1-sol'
  const upstream = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    calls.push({ url: req.url!, body })
    const request = body.messages.at(-1).content
    const content = text.includes('OMNIS_GENERATION_CHECK_OK') ? 'OMNIS_GENERATION_CHECK_OK' : request.includes('缺少资料') ? '请提供本周的记录。' : '完成 17 项工作，尚缺 3 份回执。'
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 45, completion_tokens: 9 } }))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  assert.ok(address && typeof address === 'object')
  const app = await startServer({ dataDir, port: 0 })
  let cookie = ''
  async function api(path: string, body?: Record<string, unknown>, method = body ? 'POST' : 'GET', status?: number) {
    const response = await fetch(app.url + '/api' + path, { method, headers: { Origin: app.url, Cookie: cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
    if (path === '/auth') cookie = response.headers.get('set-cookie')!.split(';')[0]
    const result: any = await response.json()
    if (status) assert.equal(response.status, status, path + JSON.stringify(result))
    else assert.ok(response.ok, path + JSON.stringify(result))
    return result
  }
  try {
    await api('/auth', { token: app.token })
    const connection = { baseUrl: 'http://127.0.0.1:' + address.port + '/v1', model, protocol: 'chat-completions' }
    const config = await api('/model-config/profiles', { ...connection, name: 'Writing loopback', apiKey: 'dummy-writing-key' })
    const profileId = config.profiles.find((p: any) => p.name === 'Writing loopback').id
    await api('/model-config', { activeProfileId: profileId }, 'PATCH')
    const tested = await api('/model-config/test-connection', { ...connection, profileId })
    assert.equal(tested.ok, true)
    assert.ok(tested.completedAt)
    assert.equal(calls.length, 1)
    const status = async () => (await api('/model-config')).connectionStatus.find((p: any) => p.profileId === profileId)
    assert.equal((await status()).lastTestSuccessAt, tested.completedAt)
    assert.equal((await status()).lastConversationSuccessAt, undefined)
    const workspace = await api('/workspaces', { name: 'Local writing' })
    const session = await api('/sessions', { workspaceId: workspace.id, title: '聊聊昨天的天气', engineId: 'openai' })
    const path = '/sessions/' + session.id
    async function submit(prompt: string, delivery: string, clientRequestId: string) {
      const turn = await api(path + '/turns', { prompt, delivery, clientRequestId, engineId: 'openai', taskKind: 'conversation' })
      for (let i = 0; i < 200; i++) {
        const detail = await api(path)
        const state = detail.turns.find((t: any) => t.id === turn.id)
        assert.notEqual(state.status, 'failed', state.error)
        if (state.status === 'completed') return detail.messages.find((m: any) => m.role === 'assistant' && m.turnId === turn.id)
        await wait(25)
      }
      assert.fail('Request did not finish')
    }
    const assets = () => api('/assets?workspaceId=' + workspace.id)
    await submit('记住：本项目用紫星七号作为内部代称', 'answer', 'store')
    await submit('忘记紫星七号', 'answer', 'forget')
    assert.equal(calls.length, 1)
    await submit('你好', 'answer', 'chat')
    assert.ok((await status()).lastConversationSuccessAt > tested.completedAt)
    await submit('帮我写周报，缺少资料', 'document', 'missing')
    assert.equal((await assets()).length, 0)
    const prompt = '写一份周报，本周完成 17 项工作，尚缺 3 份回执。'
    const message = await submit(prompt, 'document', 'write')
    for (let i = 0; i < 100 && !(await assets()).length; i++) await wait(25)
    const items = await assets()
    assert.equal(items.length, 1)
    assert.equal(items[0].name, '周报.md')
    assert.equal(items[0].sourceMessageId, message.id)
    assert.equal((await api('/documents/from-message', { messageId: message.id })).asset.id, items[0].id)
    assert.equal((await submit(prompt, 'document', 'write')).id, message.id)
    await api(path + '/turns', { prompt, delivery: 'answer', clientRequestId: 'write', engineId: 'openai', taskKind: 'conversation' }, 'POST', 409)
    assert.equal((await assets()).length, 1)
    assert.equal(calls.length, 4)
    assert.ok(calls.every(c => c.body.model === model && c.url === '/v1/chat/completions'))
    assert.doesNotMatch(JSON.stringify(calls), /紫星七号/)
    assert.equal((await status()).lastTestSuccessAt, tested.completedAt)
  } finally {
    await app.close()
    upstream.closeAllConnections()
    await new Promise<void>(resolve => upstream.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  }
})
