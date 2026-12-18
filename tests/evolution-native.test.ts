import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile, readdir, mkdir, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { EvolutionService } from '../src/server/evolution/service.js'
import { handleEvolutionRoute } from '../src/server/evolution/routes.js'
import { checkNativeRuntime } from '../src/server/evolution/native-runtime.js'
import { assertCapabilityArguments, capabilityToolDefinitions } from '../src/server/evolution/tool-definitions.js'
import { unknownUsage } from '../src/server/errors.js'
import type { CapabilityDraft, ForgeRequest, ForgeResult } from '../src/shared/evolution.js'
import type { Session, Turn, Workspace } from '../src/shared/types.js'

const source = '# /// script\n# requires-python = ">=3.11"\n# dependencies = []\n# ///\nimport json, sys\nprint(json.dumps(json.load(sys.stdin)))\n'
const schema = { type: 'object' as const, additionalProperties: true }
const draft = (): CapabilityDraft => ({ workspaceId: 'w', name: 'Native echo', summary: 'Echo JSON using Python', kind: 'tool', runtime: 'uv-python', skillMarkdown: '# Echo\nReads stdin and emits one JSON value.', source, inputSchema: schema, tests: [{ name: 'echo', input: { n: 2 }, expected: { n: 2 } }] })
const context = { workspaceId: 'w', turnId: null, engineId: 'manual', model: 'none' }
const loop = () => new Promise<void>(resolve => setImmediate(resolve))

async function fixture(generate?: (request: ForgeRequest) => Promise<ForgeResult>) {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-')), uv = join(dir, 'fixture-uv.js'), log = join(dir, 'executions.jsonl')
  const oldUv = process.env.OMNIS_UV_PATH, oldSecret = process.env.OPENAI_API_KEY
  const fake = `const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('uv 0.4.0'); process.exit(0); }
if (args.includes('-c')) { console.log('3.11.9'); process.exit(0); }
const py = args.find(a => a.endsWith('.py'));
if (!py || !args.includes('--input-stdin') || !args.includes('--no-config') || !args.includes('--no-project') || !args.includes('--no-python-downloads') || args.join(' ').length > 4096) process.exit(12);
if (process.env.OPENAI_API_KEY || process.env.OMNIS_UV_PATH || process.env.NODE_OPTIONS || process.env.PYTHONPATH) process.exit(13);
if (!fs.readFileSync(py, 'utf8').startsWith('# /// script')) process.exit(14);
let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', c => input += c); process.stdin.on('end', () => {
const value = JSON.parse(input);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({cwd:process.cwd(),args,pid:process.pid})+'\\n');
if(value.mode === 'malformed') { console.log('log before result'); console.log('{}'); }
else if(value.mode === 'invalid-utf8') process.stdout.write(Buffer.from([0x22,0xff,0x22]));
else if(value.mode === 'split-utf8') { const chunks=[[0x22,0xe7],[0x95,0x8c,0xf0,0x9f],[0x92,0xbb,0xef],[0xbf,0xbd,0x22]]; let i=0; const timer=setInterval(()=>{process.stdout.write(Buffer.from(chunks[i++]));if(i===chunks.length)clearInterval(timer)},40); }
else if(value.mode === 'huge') console.log('"'+'x'.repeat(262145)+'"');
else if(value.mode === 'deep') console.log('['.repeat(18)+'0'+']'.repeat(18));
else if(value.mode === 'fail') { console.error('Native failure '+ 'x'.repeat(3000)); process.exit(7); }
else if(value.mode === 'hang') { const child = require('node:child_process').spawn(process.execPath, [${JSON.stringify(join(dir, 'child.js'))}], {stdio:'ignore'}); fs.writeFileSync(${JSON.stringify(join(dir, 'child.pid'))},String(child.pid)); setInterval(()=>{},1000); }
else console.log(JSON.stringify(value));
});`
  await writeFile(uv, fake)
  await writeFile(join(dir, 'child.js'), `const fs = require('node:fs'); setInterval(()=>fs.writeFileSync(${JSON.stringify(join(dir, 'child.heartbeat'))},String(Date.now())),40);`)
  process.env.OMNIS_UV_PATH = uv; process.env.OPENAI_API_KEY = 'PRIVATE_FIXTURE_TOKEN'
  const at = new Date().toISOString(), workspace: Workspace = { id: 'w', name: 'fixture', path: dir, isGit: false, createdAt: at }
  const session: Session = { id: 's', workspaceId: 'w', title: 'source', engineId: 'codex', archived: false, createdAt: at, updatedAt: at }
  const turn: Turn = { id: randomUUID(), sessionId: 's', prompt: 'Echo JSON', engineId: 'codex', status: 'completed', createdAt: at, startedAt: at, completedAt: at, error: null, usage: unknownUsage(), clientRequestId: randomUUID() }
  let idle = false
  const events: { type: string; payload: any }[] = []
  const options = { dataDir: join(dir, 'data'), workspaceExists: (id: string) => id === 'w', resolveTurn: () => ({ turn, session, workspace }), generate, isIdle: () => idle, emit: (type: string, payload: unknown) => events.push({ type, payload: structuredClone(payload) }) }
  let service = await EvolutionService.open(options)
  const route = (id: string, action: string, body: Record<string, unknown> = {}) => handleEvolutionRoute(service, { method: 'POST', path: `/api/evolution/capabilities/${id}/${action}`, query: new URLSearchParams(), body })
  const approve = async (id: string) => { const c = service.get(id); return route(id, 'approve-native', { version: c.version, hash: c.hash }) }
  const executed = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { dir, uv, turn, events, route, approve, executed, idle: (value: boolean) => { idle = value }, get service() { return service }, restart: async () => { await service.close(); service = await EvolutionService.open(options) }, close: async () => { try { await service.close() } finally { if (oldUv === undefined) delete process.env.OMNIS_UV_PATH; else process.env.OMNIS_UV_PATH = oldUv; if (oldSecret === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = oldSecret; await rm(dir, { recursive: true, force: true }) } } }
}

test('native source cannot validate, promote or execute until explicit current version/hash approval', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft())
    assert.match(c.sourcePath, /source\.py$/)
    await assert.rejects(f.service.validate(c.id), /approval|approve/i)
    await assert.rejects(f.service.promote(c.id), /approval|approve/i)
    await assert.rejects(f.service.invoke(c.id, {}, 'before', context), /active|approval|approve/i)
    await assert.rejects(f.route(c.id, 'approve-native', { version: c.version + 1, hash: c.hash }), /version|changed/i)
    await assert.rejects(f.route(c.id, 'approve-native', { version: c.version, hash: '0'.repeat(64) }), /hash|changed/i)
    await assert.rejects(f.service.call('capability_invoke', { operation: 'approve-native', id: c.id, version: c.version, hash: c.hash }, context), /operation/i)
    assert.deepEqual(await f.executed(), [])
    const approved = (await f.approve(c.id))!.body as any
    assert.equal(approved.nativeApproval.version, 1); assert.equal(approved.nativeApproval.hash, c.hash)
    assert.equal(approved.nativeApproval.uvVersion, '0.4.0'); assert.equal(approved.nativeApproval.pythonVersion, '3.11.9')
    assert.equal(approved.validation, null)
    const manifestBefore = await readFile(join(dirname(c.sourcePath), 'manifest.json'), 'utf8')
    assert.equal(JSON.parse(manifestBefore).runtime, 'uv-python')
    assert.equal(JSON.parse(manifestBefore).uvVersion, '>=0.4.0')
    assert.equal(JSON.parse(manifestBefore).pythonVersion, '>=3.11')
    const validated = await f.service.validateDraft(c.id)
    assert.equal(validated.validation?.passed, true); assert.equal(validated.validation?.runtime, 'uv-python')
    await f.service.promote(c.id)
    const receipt = await f.service.invoke(c.id, { value: '中文' }, 'native', context)
    assert.deepEqual(receipt.output, { value: '中文' }); assert.equal(receipt.status, 'completed')
    assert.equal(await readFile(join(dirname(c.sourcePath), 'manifest.json'), 'utf8'), manifestBefore)
    const info = await f.service.call('capability_invoke', { operation: 'read', id: c.id }, context) as any
    assert.equal(info.runtime, 'uv-python'); assert.equal(info.runtimeInfo.hostFilesystem, true); assert.equal(info.runtimeInfo.hostNetwork, true)
    await f.restart(); assert.equal(f.service.get(c.id).nativeApproval?.hash, c.hash)
  } finally { await f.close() }
})

test('runtime, source and schema revision invalidate native approval and leave immutable old files', async () => {
  const f = await fixture()
  try {
    let c = await f.service.create(draft()); await f.approve(c.id); await f.service.validate(c.id)
    const old = c.sourcePath
    for (const change of [{ source: source + '# revision\n' }, { inputSchema: { type: 'object' as const, properties: { n: { type: 'number' as const } } } }, { runtime: 'quickjs' as const, source: 'function run(input) { return input }' }]) {
      const previous = f.service.get(c.id)
      c = await f.service.revise(c.id, change)
      assert.notEqual(c.hash, previous.hash); assert.equal(c.nativeApproval, undefined); assert.equal(c.validation, null); assert.equal(c.status, 'draft')
      if (c.runtime === 'uv-python') { await assert.rejects(f.service.validate(c.id), /approval|approve/i); await f.approve(c.id) }
    }
    assert.equal(await readFile(old, 'utf8'), source)
    assert.match(c.sourcePath, /source\.js$/)
    await assert.rejects(f.route(c.id, 'approve-native', { version: c.version, hash: c.hash }), /native|uv-python/i)
  } finally { await f.close() }
})

test('native invoke carries 256 KiB bounds through schema, tool args and persisted receipts via stdin', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.approve(c.id); await f.service.validate(c.id); await f.service.promote(c.id)
    const input = { value: '界'.repeat(70000) }
    const args = { operation: 'run', id: c.id, version: c.version, input, requestId: 'large' }
    assert.doesNotThrow(() => assertCapabilityArguments('capability_invoke', args))
    const receipt = await f.service.call('capability_invoke', args, context) as any
    assert.deepEqual(receipt.output, input); assert.equal(receipt.status, 'completed')
    await assert.rejects(f.service.invoke(c.id, { value: 'x'.repeat(262144) }, 'oversize', context), /limit|KiB|bytes/i)
    assert.throws(() => assertCapabilityArguments('capability_invoke', { ...args, input: { value: 'x'.repeat(262144) } }), /limit|KiB|bytes/i)
    const runs = await f.executed(); assert.ok(runs.every(run => run.cwd !== f.dir && run.cwd.startsWith(join(f.dir, 'data'))))
    assert.ok(runs.every(run => run.args.includes('--input-stdin')))
    assert.ok(runs.some(run => !run.args.includes('--offline')), 'explicit validation may resolve approved dependencies')
    assert.ok(runs.at(-1).args.includes('--offline'), 'invocation may not download packages')
    for (const run of runs) await assert.rejects(readdir(run.cwd), /ENOENT/)
    assert.equal(capabilityToolDefinitions.length, 2)
    await assert.rejects(f.service.call('capability_invoke', { operation: 'scratch', runtime: 'uv-python', source, input: {} }, context), /unknown|field/i)
    await assert.rejects(f.service.call('capability_invoke', { operation: 'scratch', source: 'function run(x){return x}', input }, context), /limit|KiB|bytes/i)
  } finally { await f.close() }
})

test('native malformed, oversized and deep output fail with bounded errors instead of successful receipts', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.approve(c.id); await f.service.validate(c.id); await f.service.promote(c.id)
    for (const mode of ['malformed', 'huge', 'deep', 'fail']) {
      const result = await f.service.invoke(c.id, { mode }, mode, context)
      assert.equal(result.status, 'failed', mode); assert.equal(result.output, null); assert.ok(result.error && Buffer.byteLength(result.error) <= 4000)
    }
  } finally { await f.close() }
})

test('native invalid UTF-8 cannot pass validation by silently replacing malformed bytes', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create({ ...draft(), tests: [{ name: 'malformed bytes', input: { mode: 'invalid-utf8' }, expected: '�' }] })
    await f.approve(c.id)
    const validated = await f.service.validate(c.id)
    assert.equal(validated.validation?.passed, false)
    assert.match(validated.validation!.results[0].error!, /stdout.*UTF-8/i)
    await assert.rejects(f.service.promote(c.id), /validation/i)
  } finally { await f.close() }
})

test('native invocation rejects invalid UTF-8 while preserving fragmented Unicode and valid U+FFFD', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.approve(c.id); await f.service.validate(c.id); await f.service.promote(c.id)
    const failed = await f.service.invoke(c.id, { mode: 'invalid-utf8' }, 'bad-encoding', context)
    assert.equal(failed.status, 'failed'); assert.equal(failed.output, null)
    assert.match(failed.error!, /stdout.*UTF-8/i); assert.ok(Buffer.byteLength(failed.error!) <= 4000)
    const valid = await f.service.invoke(c.id, { mode: 'split-utf8' }, 'good-encoding', context)
    assert.equal(valid.status, 'completed', valid.error ?? ''); assert.equal(valid.output, '界💻�')
  } finally { await f.close() }
})

test('native cancellation terminates descendants and cleans managed working directory', { timeout: 10000 }, async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.approve(c.id); await f.service.validate(c.id); await f.service.promote(c.id)
    const controller = new AbortController(), pending = f.service.invoke(c.id, { mode: 'hang' }, 'hang', context, controller.signal)
    for (let i = 0; i < 80 && !(await readFile(join(f.dir, 'child.heartbeat'), 'utf8').catch(() => '')); i++) await new Promise(resolve => setTimeout(resolve, 25))
    const pid = Number(await readFile(join(f.dir, 'child.pid'), 'utf8'))
    controller.abort()
    assert.equal((await pending).status, 'failed')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.throws(() => process.kill(pid, 0), /ESRCH|not found/i)
    const run = (await f.executed()).at(-1); await assert.rejects(readdir(run.cwd), /ENOENT/)
  } finally { await f.close() }
})

test('native deadline terminates the process tree without a caller abort', { timeout: 18000 }, async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.approve(c.id); await f.service.validate(c.id); await f.service.promote(c.id)
    await writeFile(f.uv, (await readFile(f.uv, 'utf8')).replace("console.log('uv 0.4.0'); process.exit(0);", "setTimeout(() => console.log('uv 0.4.0'), 800); return;").replace("console.log('3.11.9'); process.exit(0);", "setTimeout(() => console.log('3.11.9'), 800); return;"))
    const started = performance.now(), receipt = await f.service.invoke(c.id, { mode: 'hang' }, 'timeout', context)
    assert.equal(receipt.status, 'failed'); assert.match(receipt.error!, /deadline|timed out/i)
    assert.ok(performance.now() - started < 11500, '10 second execution budget includes uv/Python preflight')
    const pid = Number(await readFile(join(f.dir, 'child.pid'), 'utf8'))
    await new Promise(resolve => setTimeout(resolve, 100)); assert.throws(() => process.kill(pid, 0), /ESRCH|not found/i)
  } finally { await f.close() }
})

test('native runtime refuses a replaced managed root before running its probes', async () => {
  const f = await fixture(), linked = join(f.dir, 'replaced-root'), outside = join(f.dir, 'outside')
  try {
    await mkdir(outside); await writeFile(join(outside, 'keep.txt'), 'preserve')
    await symlink(outside, linked, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(checkNativeRuntime(linked), /junction|symbolic|owned|managed/i)
    assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'preserve')
  } finally { await unlink(linked).catch(() => {}); await f.close() }
})

test('native approval reports missing uv and incompatible Python without downloading or executing source', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft())
    process.env.OMNIS_UV_PATH = join(f.dir, 'missing-uv.exe')
    await assert.rejects(f.approve(c.id), /uv.*install|install.*uv|uv.*unavailable/i)
    process.env.OMNIS_UV_PATH = f.uv
    await writeFile(f.uv, "if(process.argv.includes('--version')) console.log('uv 0.3.9'); else process.exit(99)")
    await assert.rejects(f.approve(c.id), /uv.*0\.4/i)
    await writeFile(f.uv, "if(process.argv.includes('--version')) console.log('uv 0.4.0'); else console.log('3.10.9')")
    await assert.rejects(f.approve(c.id), /Python.*3\.11/i)
    assert.equal(f.service.get(c.id).nativeApproval, undefined); assert.deepEqual(await f.executed(), [])
  } finally { await f.close() }
})

test('service shutdown aborts native runtime probes before approval is persisted', { timeout: 9000 }, async () => {
  const f = await fixture(), pidFile = join(f.dir, 'probe.pid')
  try {
    const c = await f.service.create(draft())
    await writeFile(f.uv, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`)
    const rejected = assert.rejects(f.approve(c.id), /cancel|shutting down/i)
    for (let i = 0; i < 80 && !(await readFile(pidFile, 'utf8').catch(() => '')); i++) await new Promise(resolve => setTimeout(resolve, 25))
    const pid = Number(await readFile(pidFile, 'utf8')), started = performance.now()
    await f.service.close(); await rejected
    assert.ok(performance.now() - started < 3000, 'shutdown must cancel the probe rather than wait for its five-second timeout')
    assert.throws(() => process.kill(pid, 0), /ESRCH|not found/i)
  } finally { await f.close() }
})

test('legacy QuickJS hash and manifest remain identical after optional runtime migration', async () => {
  const f = await fixture()
  try {
    const { runtime: _, ...legacy } = { ...draft(), source: 'function run(input) { return input }' }
    const c = await f.service.create(legacy)
    const canonical = (value: any): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(',')}}` : JSON.stringify(value)
    const oldHash = createHash('sha256').update(canonical({ source: c.source, inputSchema: c.inputSchema, tests: c.tests, skillMarkdown: c.skillMarkdown })).digest('hex')
    assert.equal(c.hash, oldHash)
    const oldManifest = JSON.stringify({ id: c.id, version: c.version, hash: c.hash, inputSchema: c.inputSchema, tests: c.tests, traceIds: c.traceIds }, null, 2) + '\n'
    assert.equal(await readFile(join(dirname(c.sourcePath), 'manifest.json'), 'utf8'), oldManifest)
    await f.restart(); await f.service.validate(c.id); await f.service.promote(c.id)
    assert.deepEqual((await f.service.invoke(c.id, { n: 7 }, 'legacy', context)).output, { n: 7 })
    assert.equal(f.service.get(c.id).runtimeInfo?.hostFilesystem, false)
  } finally { await f.close() }
})

test('native Toolsmith generation persists its own phase and usage but never validates or auto-promotes', async () => {
  const f = await fixture(async request => {
    assert.equal(request.runtime, 'uv-python')
    return { document: { name: 'Native echo', summary: '', skillMarkdown: '# Echo', runtime: 'uv-python', source, inputSchema: schema }, usage: { inputTokens: 11, outputTokens: 22, cachedTokens: null, costUsd: null } }
  })
  try {
    f.service.startTrace(f.turn, 'w', 'fixture'); f.service.finishTrace(f.turn); f.service.feedbackTrace(f.turn.id, { verdict: 'accepted', sample: { input: {}, expected: {} } })
    const parent = await f.service.create({ workspaceId: 'w', name: 'Echo', summary: '', kind: 'skill', skillMarkdown: '# Echo' })
    f.service.updateSettings({ autoPromote: true })
    const job = f.service.createJob({ workspaceId: 'w', kind: 'tool', runtime: 'uv-python', parentId: parent.id, traceIds: [f.turn.id] })
    f.idle(true); await f.service.tick()
    const finished = f.service.overview('w').jobs.find(value => value.id === job.id)!
    assert.equal(finished.status, 'completed'); assert.equal(finished.phase, 'generate'); assert.ok(finished.generationDurationMs! >= 0); assert.equal(finished.validationDurationMs, null)
    assert.deepEqual(finished.usage, { inputTokens: 11, outputTokens: 22, cachedTokens: null, costUsd: null })
    const c = f.service.get(finished.capabilityId!); assert.equal(c.status, 'draft'); assert.equal(c.validation, null); assert.equal(c.nativeApproval, undefined)
    assert.deepEqual(await f.executed(), []); assert.equal(f.service.isBusy(), false)
    assert.deepEqual(f.events.filter(event => event.type === 'evolution.phase').map(event => [event.payload.phase, event.payload.status, event.payload.label]), [['generate', 'started', '[toolsmith:generate]'], ['generate', 'completed', '[toolsmith:generate]']])
  } finally { await f.close() }
})

test('QuickJS Toolsmith persists separate phase durations and validation failure without model usage inflation', async () => {
  const f = await fixture(async () => ({ document: { name: 'Wrong echo', summary: '', skillMarkdown: '# Echo', source: 'function run(input) { return 999 }', inputSchema: schema }, usage: { inputTokens: 17, outputTokens: 19, cachedTokens: null, costUsd: null } }))
  try {
    f.service.startTrace(f.turn, 'w', 'fixture'); f.service.finishTrace(f.turn); f.service.feedbackTrace(f.turn.id, { verdict: 'accepted', sample: { input: {}, expected: {} } })
    const parent = await f.service.create({ workspaceId: 'w', name: 'Echo', summary: '', kind: 'skill', skillMarkdown: '# Echo' })
    const job = f.service.createJob({ workspaceId: 'w', kind: 'tool', parentId: parent.id, traceIds: [f.turn.id] })
    f.idle(true); await f.service.tick()
    const finished = f.service.overview('w').jobs.find(value => value.id === job.id)!
    assert.equal(finished.status, 'failed'); assert.equal(finished.phase, 'validate'); assert.match(finished.error!, /\[toolsmith:validate\]/)
    assert.ok(finished.generationDurationMs! >= 0); assert.ok(finished.validationDurationMs! > 0)
    assert.deepEqual(finished.usage, { inputTokens: 17, outputTokens: 19, cachedTokens: null, costUsd: null })
    const phaseEvents = f.events.filter(event => event.type === 'evolution.phase').map(event => [event.payload.phase, event.payload.status])
    assert.deepEqual(phaseEvents, [['generate', 'started'], ['generate', 'completed'], ['validate', 'started'], ['validate', 'failed']])
    await f.restart(); assert.equal(f.service.overview('w').jobs.find(value => value.id === job.id)?.validationDurationMs, finished.validationDurationMs)
    f.idle(false)
    const retried = f.service.retryJob(job.id)
    assert.equal(retried.capabilityId, null); assert.equal(retried.phase, undefined)
    assert.equal(retried.generationDurationMs, null); assert.equal(retried.validationDurationMs, null); assert.deepEqual(retried.usage, unknownUsage())
  } finally { await f.close() }
})

test('generator cannot switch a requested QuickJS job to native or inject native approval', async () => {
  let document: any = { name: 'Native echo', summary: '', skillMarkdown: '# Echo', source, inputSchema: schema, runtime: 'uv-python' }
  const f = await fixture(async () => ({ document, usage: unknownUsage() }))
  try {
    await assert.rejects(f.service.generateDraft('wrong-runtime', { kind: 'tool', engineId: 'codex', traces: [], parent: null }), /runtime must match/i)
    document = { ...document, nativeApproval: { version: 1, hash: '0'.repeat(64) } }
    await assert.rejects(f.service.generateDraft('self-approved', { kind: 'tool', runtime: 'uv-python', engineId: 'codex', traces: [], parent: null }), /unknown field nativeApproval/i)
    assert.equal(f.service.overview('w').capabilities.length, 0); assert.deepEqual(await f.executed(), [])
  } finally { await f.close() }
})

test('installed uv executes a genuine no-dependency Python fixture offline after explicit version approval', async t => {
  const f = await fixture()
  try {
    delete process.env.OMNIS_UV_PATH
    try { await checkNativeRuntime(join(f.dir, 'runtime-probe')) }
    catch (error) { t.skip(`Optional installed uv/Python unavailable: ${String(error)}`); return }
    const c = await f.service.create(draft()); await f.approve(c.id); await f.service.validate(c.id); await f.service.promote(c.id)
    const result = await f.service.invoke(c.id, { realPython: true, message: '中文💻', size: 'x'.repeat(80000) }, 'real-uv', context)
    assert.equal(result.status, 'completed', result.error ?? ''); assert.deepEqual(result.output, { realPython: true, message: '中文💻', size: 'x'.repeat(80000) })
  } finally { await f.close() }
})

test('installed Python rejects malformed UTF-8 stdout and bounds stderr failures', async t => {
  const f = await fixture()
  try {
    delete process.env.OMNIS_UV_PATH
    try { await checkNativeRuntime(join(f.dir, 'runtime-probe')) }
    catch (error) { t.skip(`Optional installed uv/Python unavailable: ${String(error)}`); return }
    const python = source.slice(0, source.indexOf('import json')) + `import json, sys, time
value = json.load(sys.stdin)
if value.get('mode') == 'invalid-utf8':
    sys.stdout.buffer.write(bytes([34, 255, 34]))
elif value.get('mode') == 'split-utf8':
    for chunk in ([34, 231], [149, 140, 240, 159], [146, 187, 239], [191, 189, 34]):
        sys.stdout.buffer.write(bytes(chunk))
        sys.stdout.buffer.flush()
        time.sleep(0.04)
elif value.get('mode') == 'stderr':
    sys.stderr.write('Python diagnostic: ' + '界' * 3000)
    sys.exit(7)
else:
    print(json.dumps(value))
`
    const c = await f.service.create({ ...draft(), source: python }); await f.approve(c.id); await f.service.validate(c.id); await f.service.promote(c.id)
    const invalid = await f.service.invoke(c.id, { mode: 'invalid-utf8' }, 'real-invalid', context)
    assert.equal(invalid.status, 'failed'); assert.equal(invalid.output, null); assert.match(invalid.error!, /stdout.*UTF-8/i)
    const valid = await f.service.invoke(c.id, { mode: 'split-utf8' }, 'real-valid', context)
    assert.equal(valid.status, 'completed', valid.error ?? ''); assert.equal(valid.output, '界💻�')
    const diagnostic = await f.service.invoke(c.id, { mode: 'stderr' }, 'real-stderr', context)
    assert.equal(diagnostic.status, 'failed'); assert.equal(diagnostic.output, null)
    assert.match(diagnostic.error!, /code 7: Python diagnostic:/); assert.ok(Buffer.byteLength(diagnostic.error!) <= 4000)
  } finally { await f.close() }
})

test('Toolsmith isBusy retains an interrupted generator slot until callback cleanup settles', async () => {
  let release!: () => void
  const f = await fixture(request => new Promise((_, reject) => request.signal.addEventListener('abort', () => { release = () => reject(new Error('cleanup finished')) }, { once: true })))
  try {
    f.service.startTrace(f.turn, 'w', 'fixture'); f.service.finishTrace(f.turn)
    const job = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.turn.id] })
    f.idle(true); const running = f.service.tick(); await loop(); assert.equal(f.service.isBusy(), true)
    f.service.preempt(); await running; assert.equal(f.service.isBusy(), true)
    assert.equal(f.service.overview('w').jobs.find(value => value.id === job.id)?.status, 'interrupted')
    release(); await loop(); assert.equal(f.service.isBusy(), false)
    await f.service.tick(); assert.equal(f.service.overview('w').jobs.find(value => value.id === job.id)?.status, 'interrupted')
  } finally { f.service.preempt(); release?.(); await f.close() }
})

test('foreground preemptAndDrain awaits actual generator cleanup and keeps interrupted work stopped', async () => {
  let release!: () => void
  const f = await fixture(request => new Promise((_, reject) => request.signal.addEventListener('abort', () => { release = () => reject(new Error('cleanup finished')) }, { once: true })))
  try {
    f.service.startTrace(f.turn, 'w', 'fixture'); f.service.finishTrace(f.turn)
    const job = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.turn.id] })
    f.idle(true); const running = f.service.tick(); await loop()
    let drained = false
    const draining = f.service.preemptAndDrain().then(() => { drained = true })
    await running; await loop(); assert.equal(drained, false); assert.equal(f.service.isBusy(), true)
    release(); await draining; assert.equal(f.service.isBusy(), false)
    await f.service.tick(); assert.equal(f.service.overview('w').jobs.find(value => value.id === job.id)?.status, 'interrupted')
  } finally { f.service.preempt(); release?.(); await f.close() }
})

test('foreground preemptAndDrain rejects after five seconds while ignored-abort generator remains busy', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let release!: () => void
  const f = await fixture(() => new Promise((_, reject) => { release = () => reject(new Error('late cleanup finished')) }))
  try {
    f.service.startTrace(f.turn, 'w', 'fixture'); f.service.finishTrace(f.turn)
    const job = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.turn.id] })
    f.idle(true); const running = f.service.tick(); await loop()
    const rejected = assert.rejects(f.service.preemptAndDrain(), (error: any) => error.status === 503 && /5 seconds|5 second/i.test(error.message))
    await running; await loop(); t.mock.timers.tick(5001); await rejected
    assert.equal(f.service.isBusy(), true)
    assert.equal(f.service.overview('w').jobs.find(value => value.id === job.id)?.status, 'interrupted')
    release(); await loop(); assert.equal(f.service.isBusy(), false)
  } finally { f.service.preempt(); release?.(); await f.close() }
})
