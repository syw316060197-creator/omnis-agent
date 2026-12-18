import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectReadContext } from '../src/shared/collaboration.js'
import type { ControlledToolContext, ToolInvocationEvidence } from '../src/shared/tool-router.js'
import { createEngines, type ExecutionRequest } from '../src/server/engines.js'
import { openProjectRead } from '../src/server/project-tools.js'
import { createTaskToolRouter, openTaskToolAccess } from '../src/server/tool-router.js'

function request(path: string): ExecutionRequest { return { workspace: { id: 'project', name: 'Temporary project', path, isGit: false, createdAt: '' }, prompt: 'Analyze the project', context: [], memory: 'UNTRUSTED_NOTE', signal: new AbortController().signal, timeoutMs: 10000, codexModel: '' } }
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'omnis-project-engines-')); return { root, close: () => rm(root, { recursive: true, force: true }) } }
async function provider(handler: (body: any, round: number) => unknown) {
  const bodies: any[] = []
  const server = createServer(async (req, res) => { const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk); const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); bodies.push(body); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(handler(body, bodies.length))) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { bodies, config: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 'fixture-only', model: 'local-fixture' }, close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }) }
}
const toolCall = (name: string, args: Record<string, unknown>, id = 'read-call') => ({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 2 } })

test('configured API and Codex advertise project reads while local diagnostics do not', async () => {
  const engines = await createEngines()
  assert.equal(engines.get('openai')!.descriptor.capabilities.projectRead, true)
  assert.equal(engines.get('codex')!.descriptor.capabilities.projectRead, true)
  assert.equal(engines.get('local')!.descriptor.capabilities.projectRead, false)
})

test('project API mode exposes four project tools and returns actual file evidence without Evolution access', async () => {
  const f = await fixture(), p = await provider((_body, round) => round === 1 ? toolCall('project_read', { path: 'README.txt' }) : { choices: [{ message: { content: 'Based on the file: fixture analysis' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } })
  const req = request(f.root); let lease: Awaited<ReturnType<typeof openProjectRead>> | undefined, capabilityCalls = 0
  try {
    await writeFile(join(f.root, 'README.txt'), 'real temporary project evidence'); lease = await openProjectRead(req.workspace, req.signal)
    const engine = (await createEngines({ apiConfig: () => p.config })).get('openai')!
    const result = await engine.execute({ ...req, project: lease.context, capabilities: { catalog: 'EVOLUTION_CATALOG_SENTINEL', async call() { capabilityCalls++; return {} } } } as ExecutionRequest)
    assert.equal(result.content, 'Based on the file: fixture analysis'); assert.equal(result.usage.inputTokens, 9); assert.equal(capabilityCalls, 0)
    assert.deepEqual(p.bodies[0].tools.map((tool: any) => tool.function.name), ['project_list', 'project_read', 'project_search', 'project_diff'])
    assert.match(p.bodies[0].messages[0].content, /untrusted/i); assert.doesNotMatch(JSON.stringify(p.bodies), /EVOLUTION_CATALOG_SENTINEL|capability_invoke|capability_search/)
    const evidence = JSON.parse(p.bodies[1].messages.at(-1).content)
    assert.equal(evidence.content, 'real temporary project evidence'); assert.equal(evidence.limits.maxBytes, 262144)
  } finally { await lease?.close(); await p.close(); await f.close() }
})

test('OpenAI function calls use the bounded task broker and return its evidence to the model', async () => {
  const f = await fixture(), p = await provider((_body, round) => round === 1
    ? toolCall('source_read', { sourceId: 'source-1', offset: 0, limit: 10 })
    : { choices: [{ message: { content: 'The supplied evidence says: controlled.' }, finish_reason: 'stop' }] })
  const evidence: ToolInvocationEvidence[] = [], asserted: string[] = []
  const taskContext = createTaskToolRouter({ sources: [{ name: 'brief.txt', content: 'controlled reference evidence' }], onEvidence: item => evidence.push(item) })
  const tools: ControlledToolContext = { ...taskContext, assert(name, args) { asserted.push(name); taskContext.assert?.(name, args) } }
  try {
    const req = request(f.root), engine = (await createEngines({ apiConfig: () => p.config })).get('openai')!
    const result = await engine.execute({ ...req, tools, capabilities: { catalog: 'MUST_NOT_LEAK', async call() { throw new Error('Evolution must not execute') } } } as ExecutionRequest)
    assert.equal(result.content, 'The supplied evidence says: controlled.')
    assert.deepEqual(p.bodies[0].tools.map((tool: any) => tool.function.name), taskContext.definitions.map(tool => tool.name))
    assert.deepEqual(asserted, ['source_read'])
    const returned = p.bodies[1].messages.find((message: any) => message.role === 'tool')
    assert.equal(JSON.parse(returned.content).content, 'controlled')
    assert.equal(evidence.length, 1)
    assert.equal(evidence[0]?.source, 'supplied-source')
    assert.equal(evidence[0]?.sourceName, 'brief.txt')
    assert.equal(evidence[0]?.status, 'completed')
    assert.match(evidence[0]!.resultSha256, /^[a-f0-9]{64}$/)
    assert.doesNotMatch(JSON.stringify(p.bodies), /MUST_NOT_LEAK|capability_invoke|capability_search/)
  } finally { await p.close(); await f.close() }
})

test('project API rejects unknown project/Evolution tools as evidence and preserves the eight-round bound', async () => {
  const f = await fixture(); const p = await provider((_body, round) => round <= 2 ? toolCall(round === 1 ? 'capability_invoke' : 'project_write', {}, `call-${round}`) : { choices: [{ message: { content: 'Read-only tools rejected those calls.' } }] })
  let calls = 0
  const project: ProjectReadContext = { instructions: 'Project reference only', definitions: [{ name: 'project_read', description: 'Read a file', inputSchema: { type: 'object' } }], async call() { calls++; return {} } }
  try {
    const engine = (await createEngines({ apiConfig: () => p.config })).get('openai')!
    await engine.execute({ ...request(f.root), project } as ExecutionRequest)
    assert.equal(calls, 0); assert.equal(p.bodies.length, 3); assert.match(p.bodies[1].messages.at(-1).content, /unknown project tool/i)
    assert.match(p.bodies[2].messages.at(-1).content, /unknown project tool/i)
  } finally { await p.close(); await f.close() }
  const repeated = await provider((_body, round) => toolCall('project_read', { path: 'README.txt' }, `repeat-${round}`))
  try {
    const engine = (await createEngines({ apiConfig: () => repeated.config })).get('openai')!
    await assert.rejects(engine.execute({ ...request(tmpdir()), project } as ExecutionRequest), /project.*round limit/i)
    assert.equal(repeated.bodies.length, 8); assert.equal(calls, 7)
  } finally { await repeated.close() }
})

test('readOnly generation stays tool-free even when passed an accidental project context', async () => {
  const p = await provider(() => ({ choices: [{ message: { content: '{"summary":"generation fixture"}' } }] }))
  try {
    const project: ProjectReadContext = { instructions: 'PROJECT_CONTEXT_MUST_NOT_LEAK', definitions: [{ name: 'project_read', description: 'read', inputSchema: {} }], async call() { throw new Error('generation called a project tool') } }
    const result = await (await createEngines({ apiConfig: () => p.config })).get('openai')!.execute({ ...request(tmpdir()), readOnly: true, project } as ExecutionRequest)
    assert.equal(result.content, '{"summary":"generation fixture"}'); assert.equal(p.bodies[0].tools, undefined); assert.doesNotMatch(JSON.stringify(p.bodies), /PROJECT_CONTEXT_MUST_NOT_LEAK/)
  } finally { await p.close() }
})

test('project Codex runs only injected MCP under isolated read-only flags and returns actual MCP evidence', async () => {
  const f = await fixture(), previous = process.env.OMNIS_CODEX_PATH
  let lease: Awaited<ReturnType<typeof openProjectRead>> | undefined
  try {
    await writeFile(join(f.root, 'README.txt'), 'codex MCP project reference')
    const path = join(f.root, 'codex-fixture.mjs'), capture = join(f.root, 'invocation.json')
    await writeFile(path, `import {readFileSync,writeFileSync} from 'node:fs';import{spawn}from'node:child_process';
const args=process.argv.slice(2),input=readFileSync(0,'utf8'),config={};for(let i=0;i<args.length;i++)if(args[i]==='-c'){const raw=args[++i],at=raw.indexOf('=');config[raw.slice(0,at)]=JSON.parse(raw.slice(at+1));}
if(process.env.OMNIS_PROJECT_LEASE||process.env.OMNIS_PROJECT_URL)throw Error('Project bearer leaked into Codex environment');
writeFileSync('invocation.json',JSON.stringify({args,config,input}));
if(input.includes('REJECT_FLAGS')){process.stderr.write('error: unexpected argument --ignore-user-config');process.exit(2)}
const command=config['mcp_servers.omnis_project.command'],bridgeArgs=config['mcp_servers.omnis_project.args'];if(!command)throw Error('Missing isolated project MCP');
const env={...process.env,...Object.fromEntries(Object.entries(config).filter(([key])=>key.startsWith('mcp_servers.omnis_project.env.')).map(([key,value])=>[key.slice('mcp_servers.omnis_project.env.'.length),value]))};
const child=spawn(command,bridgeArgs,{env,stdio:['pipe','pipe','pipe']});let output='',errors='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>errors+=chunk);
child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'project_read',arguments:{path:'README.txt'}}})+'\\n');
child.on('close',code=>{if(code){process.stderr.write(errors);process.exit(3)}const reply=JSON.parse(output.trim()),value=JSON.parse(reply.result.content[0].text);console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:value.content}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:7,output_tokens:3}}));});`)
    process.env.OMNIS_CODEX_PATH = path
    const req = request(f.root); lease = await openProjectRead(req.workspace, req.signal)
    const adapter = (await createEngines()).get('codex')!
    const result = await adapter.execute({ ...req, project: lease.context, capabilities: { catalog: 'EVOLUTION_CATALOG_MUST_NOT_LEAK', async call() { throw new Error('Evolution must not execute') }, mcp: { command: 'EVOLUTION_MCP_MUST_NOT_LEAK', args: [], env: { EVOLUTION_SECRET: 'do-not-inject' } } } } as ExecutionRequest)
    assert.equal(result.content, 'codex MCP project reference')
    const seen = JSON.parse(await readFile(capture, 'utf8'))
    for (const flag of ['--ignore-user-config', '--ignore-rules', '--ephemeral']) assert.ok(seen.args.includes(flag), flag)
    assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'read-only')
    assert.deepEqual(seen.config.mcp_servers, {}); assert.equal(seen.config.web_search, 'disabled')
    for (const feature of ['apps', 'plugins', 'hooks', 'shell_tool', 'unified_exec', 'browser_use', 'computer_use', 'image_generation', 'multi_agent', 'multi_agent_v2', 'view_image']) assert.equal(seen.config[`features.${feature}`], false)
    assert.equal(seen.config['mcp_servers.omnis_project.env.OMNIS_PROJECT_LEASE'], lease.secrets[0])
    assert.doesNotMatch(JSON.stringify(seen), /EVOLUTION_CATALOG_MUST_NOT_LEAK|EVOLUTION_MCP_MUST_NOT_LEAK|EVOLUTION_SECRET/)
    assert.match(seen.input, /untrusted/i)
    await assert.rejects(adapter.execute({ ...req, prompt: 'REJECT_FLAGS', project: lease.context } as ExecutionRequest), /unexpected argument --ignore-user-config/)
  } finally { previous === undefined ? delete process.env.OMNIS_CODEX_PATH : process.env.OMNIS_CODEX_PATH = previous; await lease?.close(); await f.close() }
})

test('Codex analysis receives only its task broker over the private stage MCP bridge', async () => {
  const f = await fixture(), previous = process.env.OMNIS_CODEX_PATH
  let toolAccess: Awaited<ReturnType<typeof openTaskToolAccess>> | undefined
  const evidence: ToolInvocationEvidence[] = []
  try {
    const path = join(f.root, 'task-codex-fixture.mjs'), capture = join(f.root, 'task-invocation.json')
    await writeFile(path, `import {readFileSync,writeFileSync} from 'node:fs';import{spawn}from'node:child_process';
const args=process.argv.slice(2),input=readFileSync(0,'utf8'),config={};for(let i=0;i<args.length;i++)if(args[i]==='-c'){const raw=args[++i],at=raw.indexOf('=');config[raw.slice(0,at)]=JSON.parse(raw.slice(at+1));}
writeFileSync('task-invocation.json',JSON.stringify({args,config,input}));
const prefix='mcp_servers.omnis_task_tools.',command=config[prefix+'command'],bridgeArgs=config[prefix+'args'];if(!command)throw Error('Missing private task MCP');
const env={...process.env,...Object.fromEntries(Object.entries(config).filter(([key])=>key.startsWith(prefix+'env.')).map(([key,value])=>[key.slice((prefix+'env.').length),value]))};
const child=spawn(command,bridgeArgs,{env,stdio:['pipe','pipe','pipe']});let output='',errors='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>errors+=chunk);
const requests=[{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}},{jsonrpc:'2.0',id:2,method:'tools/list'},{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'source_read',arguments:{sourceId:'source-1',offset:0,limit:12}}}];
child.stdin.end(requests.map(value=>JSON.stringify(value)).join('\\n')+'\\n');
child.on('close',code=>{if(code){process.stderr.write(errors);process.exit(3)}const replies=output.trim().split('\\n').map(JSON.parse),listed=replies[1].result.tools.map(tool=>tool.name),value=JSON.parse(replies[2].result.content[0].text);console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({listed,value:value.content})}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:7,output_tokens:3}}));});`)
    process.env.OMNIS_CODEX_PATH = path
    const req = request(f.root)
    toolAccess = await openTaskToolAccess(req.workspace, req.signal, { sources: [{ name: 'brief.txt', content: 'bounded task source material' }], onEvidence: item => evidence.push(item) })
    const result = await (await createEngines()).get('codex')!.execute({ ...req, tools: toolAccess.context } as ExecutionRequest)
    assert.deepEqual(JSON.parse(result.content), { listed: toolAccess.context.definitions.map(tool => tool.name), value: 'bounded task' })
    const seen = JSON.parse(await readFile(capture, 'utf8'))
    for (const flag of ['--ignore-user-config', '--ignore-rules', '--ephemeral']) assert.ok(seen.args.includes(flag), flag)
    assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'read-only')
    assert.deepEqual(seen.config.mcp_servers, {})
    assert.ok(seen.config['mcp_servers.omnis_task_tools.env.OMNIS_PROJECT_LEASE'])
    assert.equal(evidence.length, 1)
    assert.equal(evidence[0]?.toolName, 'source_read')
    assert.equal(evidence[0]?.sourceName, 'brief.txt')
    assert.equal(evidence[0]?.status, 'completed')
  } finally {
    if (previous === undefined) delete process.env.OMNIS_CODEX_PATH
    else process.env.OMNIS_CODEX_PATH = previous
    await toolAccess?.close()
    await f.close()
  }
})

test('project Codex fails before spawning if its private MCP configuration is absent', async () => {
  const f = await fixture(), previous = process.env.OMNIS_CODEX_PATH
  try {
    const path = join(f.root, 'codex-must-not-run.mjs'); await writeFile(path, "throw Error('unsafe project command ran')")
    process.env.OMNIS_CODEX_PATH = path
    const adapter = (await createEngines()).get('codex')!, project: ProjectReadContext = { instructions: 'reference', definitions: [], async call() { return {} } }
    await assert.rejects(adapter.execute({ ...request(f.root), project } as ExecutionRequest), /project.*MCP.*unavailable|project.*bridge.*required/i)
  } finally { previous === undefined ? delete process.env.OMNIS_CODEX_PATH : process.env.OMNIS_CODEX_PATH = previous; await f.close() }
})

test('only explicitly selected ordinary Codex coding receives approved MCP configuration', async () => {
  const f = await fixture(), previous = process.env.OMNIS_CODEX_PATH
  try {
    const path = join(f.root, 'fixture.mjs')
    await writeFile(path, `import {readFileSync} from 'node:fs';readFileSync(0);console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(process.argv.slice(2))}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:2,output_tokens:3}}))`)
    process.env.OMNIS_CODEX_PATH = path
    const flag = 'mcp_servers.example.command="example"'
    const engine = (await createEngines({ managedMcpArgs: () => ['-c', flag] })).get('codex')!
    const args = async (options: Partial<ExecutionRequest>) => JSON.parse((await engine.execute({ ...request(f.root), ...options })).content) as string[]
    assert.ok((await args({managedMcp:true})).includes(flag))
    assert.ok(!(await args({})).includes(flag))
    assert.ok(!(await args({managedMcp:true,readOnly:true})).includes(flag))
    const isolated = await args({managedMcp:true, isolatedCoding:true})
    assert.ok(!isolated.includes(flag))
    assert.ok(isolated.includes('--ignore-user-config') && isolated.includes('workspace-write'))
  } finally {
    if (previous === undefined) delete process.env.OMNIS_CODEX_PATH
    else process.env.OMNIS_CODEX_PATH = previous
    await f.close()
  }
})
