import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEngines } from '../src/server/engines.js'
import { forgeGenerator } from '../src/server/evolution-integration.js'
import { Repository } from '../src/server/repository.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'
import { unknownUsage } from '../src/server/errors.js'

test('Toolsmith retains its starting Codex model during directory preparation and reads saved changes for the next generation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-forge-codex-model-'))
  await mkdir(join(root, 'workspaces'))
  const repository = new Repository(join(root, 'main.sqlite'))
  repository.setSetting('codexModel', 'forge-before')
  const models: string[] = []
  const engine: EngineAdapter = { descriptor: { id: 'codex', name: 'Fixture', description: '', ready: true, capabilities: { steer: false, tools: false, write: false } }, async execute(request) {
    models.push(request.codexModel)
    return { content: '{"name":"Recipe","summary":"Fixture","skillMarkdown":"# Recipe"}', usage: unknownUsage() }
  } }
  try {
    const generate = forgeGenerator(root, new Map([['codex', engine]]), repository)
    const request = { kind: 'skill' as const, traces: [], parent: null, engineId: 'codex', signal: new AbortController().signal }
    const running = generate(request)
    repository.setSetting('codexModel', 'forge-after')
    assert.equal((await running).document.name, 'Recipe')
    assert.deepEqual(models, ['forge-before'])
    await generate(request)
    assert.deepEqual(models, ['forge-before', 'forge-after'])
    assert.deepEqual(await readdir(join(root, 'workspaces')), [])
  } finally { repository.close(); await rm(root, { recursive: true, force: true }) }
})

test('Toolsmith native generation ignores ambient config and tools and cleans its owned working directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-forge-adapter-'))
  await mkdir(join(root, 'workspaces'))
  const original = process.env.OMNIS_CODEX_PATH
  const executable = join(root, 'generator.cjs'), record = join(root, 'invocation.json')
  await writeFile(executable, `
const fs=require('node:fs');
fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),entries:fs.readdirSync('.'),prompt:fs.readFileSync(0,'utf8')}));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({name:'Recipe',summary:'Test only',skillMarkdown:'# Recipe'})}}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:7,output_tokens:4}}));
`)
  process.env.OMNIS_CODEX_PATH = executable
  const repository = new Repository(join(root, 'main.sqlite'))
  try {
    const generator = forgeGenerator(root, await createEngines(), repository)
    const result = await generator({ kind: 'skill', traces: [], parent: null, engineId: 'codex', signal: new AbortController().signal })
    assert.equal(result.document.name, 'Recipe')
    assert.equal(result.usage.inputTokens, 7)
    const seen = JSON.parse(await readFile(record, 'utf8'))
    assert.deepEqual(seen.entries, [])
    assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'read-only')
    for (const flag of ['--ignore-user-config', '--ignore-rules', '--ephemeral']) assert.ok(seen.args.includes(flag), `Missing ${flag}`)
    for (const feature of ['apps', 'plugins', 'hooks', 'shell_tool', 'unified_exec', 'browser_use', 'computer_use', 'image_generation']) assert.ok(seen.args.includes(`features.${feature}=false`), `Enabled ${feature}`)
    assert.equal(seen.args.some((arg: string) => arg.startsWith('mcp_servers.omnis.')), false)
    assert.match(seen.prompt, /untrusted historical evidence/)
    assert.deepEqual(await readdir(join(root, 'workspaces')), [])
  } finally {
    repository.close()
    original === undefined ? delete process.env.OMNIS_CODEX_PATH : process.env.OMNIS_CODEX_PATH = original
    await rm(root, { recursive: true, force: true })
  }
})

test('Toolsmith API generation takes each explicit role model callback and omits empty overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-forge-model-'))
  await mkdir(join(root, 'workspaces'))
  const repository = new Repository(join(root, 'main.sqlite'))
  let model = 'first-forge-model'
  const requests: ExecutionRequest[] = []
  const engine: EngineAdapter = { descriptor: { id: 'openai', name: 'Fixture', description: '', ready: true, capabilities: { steer: false, tools: false, write: false } }, async execute(request) {
    requests.push(request)
    return { content: '{"name":"Recipe","summary":"Fixture","skillMarkdown":"# Recipe"}', usage: unknownUsage() }
  } }
  try {
    const generate = forgeGenerator(root, new Map([['openai', engine]]), repository, () => model)
    const request = { kind: 'skill' as const, traces: [], parent: null, engineId: 'openai', signal: new AbortController().signal }
    await generate(request); model = 'second-forge-model'; await generate(request); model = ''; await generate(request)
    assert.deepEqual(requests.map(value => value.apiModel), ['first-forge-model', 'second-forge-model', undefined])
  } finally { repository.close(); await rm(root, { recursive: true, force: true }) }
})

test('Toolsmith captures its API provider and default model before preparing the working directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-forge-captured-provider-'))
  await mkdir(join(root, 'workspaces'))
  const repository = new Repository(join(root, 'main.sqlite'))
  const requests: { path: string; authorization?: string; model: string }[] = []
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(part)
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
    requests.push({ path: request.url!, authorization: request.headers.authorization, model: body.model })
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ choices: [{ message: { content: '{"name":"Recipe","summary":"Fixture","skillMarkdown":"# Recipe"}' }, finish_reason: 'stop' }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  let current = { baseUrl: origin + '/before', apiKey: 'dummy-forge-before-key', model: 'before-model' }
  try {
    const generate = forgeGenerator(root, await createEngines({ apiConfig: () => current }), repository)
    const running = generate({ kind: 'skill', traces: [], parent: null, engineId: 'openai', signal: new AbortController().signal })
    current = { baseUrl: origin + '/after', apiKey: 'dummy-forge-after-key', model: 'after-model' }
    await running
    assert.deepEqual(requests, [{ path: '/before/chat/completions', authorization: 'Bearer dummy-forge-before-key', model: 'before-model' }])
    assert.deepEqual(await readdir(join(root, 'workspaces')), [])
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); repository.close(); await rm(root, { recursive: true, force: true }) }
})
