import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.js'
import { writeFile } from 'node:fs/promises'
import { EvolutionService } from '../src/server/evolution/service.js'

test('daemon closes connections and releases its data lock when evolution cleanup reports failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-close-failure-'))
  const app = await startServer({ dataDir: root, port: 0, host: '127.0.0.1' })
  const original = EvolutionService.prototype.close
  EvolutionService.prototype.close = async function() { await original.call(this); throw new Error('Test cleanup diagnostic') }
  try { await assert.rejects(app.close(), /Test cleanup diagnostic/) }
  finally { EvolutionService.prototype.close = original }
  try {
    const reopened = await startServer({ dataDir: root, port: 0, host: '127.0.0.1' })
    await reopened.close()
    assert.equal(app.server.listening, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('authenticated HTTP captures real turns and persists validated capability promotion/run/melt lifecycle', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-evolution-integration-'))
  const dataDir = join(root, 'data'), project = join(root, 'project')
  await mkdir(project)
  let app = await startServer({ dataDir, host: '127.0.0.1', port: 0 })
  let cookie = ''
  async function send(path: string, method = 'GET', body?: unknown) {
    return fetch(app.url + '/api' + path, { method, headers: { Cookie: cookie, Origin: app.url, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
  }
  async function ok(path: string, method = 'GET', body?: unknown) {
    const response = await send(path, method, body), value: any = await response.json()
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(value)}`)
    return value
  }
  async function login() { const response = await send('/auth', 'POST', { token: app.token }); cookie = response.headers.get('set-cookie')!.split(';')[0] }
  try {
    assert.equal((await send('/evolution?workspaceId=missing')).status, 401)
    await login()
    const workspace = await ok('/workspaces', 'POST', { name: 'Temporary', path: project })
    const session = await ok('/sessions', 'POST', { workspaceId: workspace.id, engineId: 'local', title: 'Trace fixture' })
    const turn = await ok(`/sessions/${session.id}/turns`, 'POST', { clientRequestId: 'trace-1', prompt: 'Read local facts', engineId: 'local' })
    for (let attempt = 0; attempt < 80; attempt++) { const detail = await ok(`/sessions/${session.id}`); if (detail.turns[0].status === 'completed') break; await new Promise(resolve => setTimeout(resolve, 25)) }
    const overview = await ok(`/evolution?workspaceId=${workspace.id}`)
    assert.equal(overview.traces.length, 1)
    assert.equal(overview.traces[0].id, turn.id)
    assert.equal(overview.traces[0].status, 'completed')
    assert.equal(overview.traces[0].feedback, 'unrated')
    assert.equal(overview.settings.autoForge, false)
    await ok(`/evolution/traces/${turn.id}/feedback`, 'POST', { verdict: 'accepted', family: 'trim', sample: { input: { value: ' hi ' }, expected: 'hi' } })
    const tool = await ok('/evolution/capabilities', 'POST', { workspaceId: workspace.id, kind: 'tool', name: 'Trim', summary: 'Remove surrounding whitespace', skillMarkdown: '# Trim\nUse for known whitespace normalization.', source: 'function run(input) { return input.value.trim(); }', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }, traceIds: [turn.id] })
    assert.equal(tool.status, 'draft')
    assert.equal((await send(`/evolution/capabilities/${tool.id}/promote`, 'POST')).status, 409)
    const validated = await ok(`/evolution/capabilities/${tool.id}/validate`, 'POST')
    assert.equal(validated.validation.passed, true)
    assert.equal((await ok(`/evolution/capabilities/${tool.id}/promote`, 'POST')).status, 'active')
    const run = await ok(`/evolution/capabilities/${tool.id}/run`, 'POST', { input: { value: ' next ' }, clientRequestId: 'run-1' })
    assert.equal(run.output, 'next')
    const repeated = await ok(`/evolution/capabilities/${tool.id}/run`, 'POST', { input: { value: ' next ' }, clientRequestId: 'run-1' })
    assert.equal(run.id, repeated.id)
    const source = await readFile(tool.sourcePath, 'utf8')
    assert.match(source, /function run/)
    assert.equal((await ok(`/evolution/capabilities/${tool.id}/melt`, 'POST', { reason: 'Use a general recipe instead' })).status, 'melted')
    assert.equal((await send(`/evolution/capabilities/${tool.id}/run`, 'POST', { input: { value: ' x ' }, clientRequestId: 'run-2' })).status, 409)
    assert.equal(await readFile(tool.sourcePath, 'utf8'), source)
    await app.close()
    app = await startServer({ dataDir, host: '127.0.0.1', port: 0 }); cookie = ''; await login()
    const persisted = await ok(`/evolution?workspaceId=${workspace.id}`)
    assert.equal(persisted.capabilities[0].status, 'melted')
    assert.equal(persisted.traces[0].feedback, 'accepted')
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

test('Codex receives a working scoped MCP process and observed secrets are redacted', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-evolution-native-'))
  const originalPath = process.env.OMNIS_CODEX_PATH
  const executable = join(root, 'fixture.cjs')
  await writeFile(executable, String.raw`
const {spawn}=require('node:child_process');
const args=process.argv.slice(2), config={};
console.log(JSON.stringify({type:'thread.started',thread_id:require('node:crypto').randomUUID()}));
for(let i=0;i<args.length;i++)if(args[i]==='-c'){const entry=args[++i],at=entry.indexOf('=');config[entry.slice(0,at)]=entry.slice(at+1)}
const command=JSON.parse(config['mcp_servers.omnis.command']);
const bridgeArgs=JSON.parse(config['mcp_servers.omnis.args']);
const bridgeEnv=Object.fromEntries(Object.entries(config).filter(([key])=>key.startsWith('mcp_servers.omnis.env.')).map(([key,value])=>[key.slice('mcp_servers.omnis.env.'.length),JSON.parse(value)]));
require('node:fs').readFileSync(0,'utf8');
const child=spawn(command,bridgeArgs,{env:{...process.env,...bridgeEnv},windowsHide:true,stdio:['pipe','pipe','pipe']});
let buffer='',handled=false;
child.stderr.on('data',chunk=>process.stderr.write(chunk));
const timer=setTimeout(()=>{child.kill();process.exit(2)},6000);
child.stdout.on('data',chunk=>{buffer+=chunk;let at;while((at=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);const response=JSON.parse(line);if(response.id===1&&!handled){handled=true;if(!response.result||response.result.isError)throw Error('MCP failed');console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'echo '+bridgeEnv.OMNIS_CAPABILITY_LEASE,aggregated_output:'actual-observed-output',exit_code:0}}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Scoped MCP answered: '+bridgeEnv.OMNIS_CAPABILITY_LEASE}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,output_tokens:2}}));child.stdin.end();}}});
child.on('exit',code=>{clearTimeout(timer);process.exit(handled&&code===0?0:3)});
child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'capability_search',arguments:{query:'normalize'}}})+'\n');
`)
  process.env.OMNIS_CODEX_PATH = executable
  let app: Awaited<ReturnType<typeof startServer>> | undefined
  try {
    app = await startServer({ dataDir: join(root, 'data'), port: 0, host: '127.0.0.1' })
    const auth = await fetch(app.url + '/api/auth', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) })
    const cookie = auth.headers.get('set-cookie')!.split(';')[0]
    const send = async (path: string, body?: unknown) => { const response = await fetch(app!.url + '/api' + path, { method: body ? 'POST' : 'GET', headers: { Cookie: cookie, Origin: app!.url, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); assert.equal(response.ok, true); return response.json() }
    const workspace: any = await send('/workspaces', { name: 'Fixture' })
    const session: any = await send('/sessions', { workspaceId: workspace.id, engineId: 'codex' })
    const turn: any = await send(`/sessions/${session.id}/turns`, { prompt: 'List capabilities', engineId: 'codex', taskKind: 'coding', clientRequestId: 'native-mcp' })
    let detail: any
    for (let i = 0; i < 100; i++) { detail = await send(`/sessions/${session.id}`); if (!['queued', 'running'].includes(detail.turns[0].status)) break; await new Promise(resolve => setTimeout(resolve, 50)) }
    assert.equal(detail.turns[0].status, 'completed', detail.turns[0].error)
    assert.equal(detail.turns[0].nativeSession?.resumed, false)
    assert.equal(detail.messages.find((message: any) => message.role === 'assistant').content, 'Scoped MCP answered: [redacted]')
    const trace: any = await send(`/evolution/traces/${turn.id}`)
    assert.equal(trace.capture, 'observed')
    assert.equal(trace.steps[0].label, 'echo [redacted]')
    assert.equal(trace.steps[0].output, 'actual-observed-output')
    assert.equal(trace.usage.inputTokens, 11)
  } finally { await app?.close(); originalPath === undefined ? delete process.env.OMNIS_CODEX_PATH : process.env.OMNIS_CODEX_PATH = originalPath; await rm(root, { recursive: true, force: true }) }
})
