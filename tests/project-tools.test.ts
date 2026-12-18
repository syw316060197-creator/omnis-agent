import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import type { Workspace } from '../src/shared/types.js'
import type { ProjectReadContext } from '../src/shared/collaboration.js'
import { runProcess } from '../src/server/process.js'
import { readProjectBridgeConfig } from '../src/server/project-mcp.js'

type ProjectLease = { context: ProjectReadContext; secrets: string[]; close(): Promise<void> }
async function open(workspace: Workspace, signal = new AbortController().signal): Promise<ProjectLease> {
  const module = await import('../src/server/project-tools.js').catch(() => null)
  assert.equal(typeof module?.openProjectRead, 'function', 'project reads need the workspace-bound broker')
  return module!.openProjectRead(workspace, signal)
}
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'omnis-project-tools-')), root = join(base, 'project')
  await mkdir(root)
  const workspace: Workspace = { id: 'fixture', name: 'Project fixture', path: root, isGit: false, createdAt: '' }
  return { base, root, workspace, close: () => rm(base, { recursive: true, force: true }) }
}

test('project reads expose exactly four fixed tools and reject unknown tools, fields and escaping paths', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await writeFile(join(f.base, 'outside.txt'), 'outside secret'); await writeFile(join(f.root, 'README.txt'), 'project reference')
    lease = await open(f.workspace)
    assert.deepEqual(lease.context.definitions.map(tool => tool.name), ['project_list', 'project_read', 'project_search', 'project_diff'])
    assert.match(lease.context.instructions, /untrusted/i)
    for (const [name, args] of [['project_write', { path: 'README.txt' }], ['project_read', { path: 'README.txt', executable: true }], ['project_diff', { path: '.' }], ['project_search', { query: 'x', regexp: true }], ['project_read', { path: '../outside.txt' }], ['project_read', { path: join(f.base, 'outside.txt') }], ['project_read', { path: 'README.txt:stream' }], ['project_read', { path: 'bad\0path' }]] as const) {
      await assert.rejects(lease.context.call(name, args), /unknown|relative|leaves|field/i)
    }
    const result: any = await lease.context.call('project_read', { path: 'README.txt' })
    assert.equal(result.content, 'project reference'); assert.equal(result.truncated, false)
    assert.equal(result.limits.maxBytes, 262144); assert.equal(result.limits.maxCalls, 16)
    assert.equal(await readFile(join(f.base, 'outside.txt'), 'utf8'), 'outside secret')
  } finally { await lease?.close(); await f.close() }
})

test('project reads reject junction escapes and a workspace root replaced after lease creation', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await mkdir(join(f.base, 'outside')); await writeFile(join(f.base, 'outside', 'secret.txt'), 'never exposed')
    await symlink(join(f.base, 'outside'), join(f.root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    lease = await open(f.workspace)
    await assert.rejects(lease.context.call('project_read', { path: 'link/secret.txt' }), /link leaves/i)
    const listing: any = await lease.context.call('project_list', {})
    assert.equal(listing.entries.some((entry: any) => entry.name === 'link'), false)
    await rename(f.root, join(f.base, 'original'))
    await symlink(join(f.base, 'outside'), f.root, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(lease.context.call('project_read', { path: 'secret.txt' }), /root.*replaced/i)
  } finally { await lease?.close(); await f.close() }
})

test('project_list bounds returned entries and states when a larger directory is truncated', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await Promise.all(Array.from({ length: 505 }, (_, i) => writeFile(join(f.root, `${String(i).padStart(3, '0')}.txt`), 'x')))
    await mkdir(join(f.root, '.git')); await mkdir(join(f.root, 'node_modules'))
    lease = await open(f.workspace)
    const result: any = await lease.context.call('project_list', { path: '.' })
    assert.equal(result.entries.length, 500); assert.equal(result.truncated, true)
    assert.ok(result.scannedEntries <= 1000); assert.equal(result.limits.maxEntries, 500)
    assert.equal(result.entries.some((entry: any) => ['.git', 'node_modules'].includes(entry.name)), false)
  } finally { await lease?.close(); await f.close() }
})

test('project_read truncates at UTF-8 boundaries and rejects binary and malformed UTF-8 files', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await writeFile(join(f.root, 'large.txt'), 'a'.repeat(262143) + '中尾')
    await writeFile(join(f.root, 'binary.bin'), Buffer.from([1, 0, 2])); await writeFile(join(f.root, 'invalid.txt'), Buffer.from([0xc3, 0x28]))
    lease = await open(f.workspace)
    const result: any = await lease.context.call('project_read', { path: 'large.txt' })
    assert.equal(result.content, 'a'.repeat(262143)); assert.equal(result.truncated, true)
    assert.equal(result.bytesReturned, 262143); assert.equal(result.limits.maxBytes, 262144)
    assert.equal(result.content.includes('\ufffd'), false)
    await assert.rejects(lease.context.call('project_read', { path: 'binary.bin' }), /binary/i)
    await assert.rejects(lease.context.call('project_read', { path: 'invalid.txt' }), /UTF-8/i)
  } finally { await lease?.close(); await f.close() }
})

test('project_search treats regex syntax literally, excludes dependency/Git trees and bounds snippets and matches', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await mkdir(join(f.root, '.git')); await mkdir(join(f.root, 'node_modules'))
    await writeFile(join(f.root, '.git', 'private.txt'), '[a-z]+'); await writeFile(join(f.root, 'node_modules', 'private.txt'), '[a-z]+')
    await writeFile(join(f.root, 'source.txt'), 'abc\n' + 'prefix [a-z]+ suffix\n'.repeat(110) + 'long ' + 'x'.repeat(400))
    lease = await open(f.workspace)
    const result: any = await lease.context.call('project_search', { query: '[a-z]+' })
    assert.equal(result.matches.length, 100); assert.equal(result.truncated, true)
    assert.deepEqual(result.matches[0], { path: 'source.txt', line: 2, snippet: 'prefix [a-z]+ suffix' })
    assert.ok(result.matches.every((match: any) => match.path === 'source.txt' && match.snippet.length <= 300))
    assert.equal(result.limits.maxMatches, 100); assert.equal(result.limits.maxFiles, 200); assert.equal(result.limits.maxScanBytes, 2097152)
    const long: any = await lease.context.call('project_search', { query: 'x'.repeat(20) })
    assert.equal(long.matches.length, 1); assert.ok(long.matches[0].snippet.length <= 300)
    assert.ok(long.matches[0].snippet.includes('x'.repeat(20)))
  } finally { await lease?.close(); await f.close() }
})

test('project_search bounds aggregate bytes across large files and reports truncated file prefixes', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await Promise.all(Array.from({ length: 12 }, (_, i) => writeFile(join(f.root, `${i}.txt`), 'prefix needle\n' + 'x'.repeat(300000))))
    lease = await open(f.workspace)
    const result: any = await lease.context.call('project_search', { query: 'needle' })
    assert.equal(result.truncated, true); assert.ok(result.bytesScanned <= 2097152)
    assert.ok(result.filesScanned <= 200); assert.ok(result.limitReasons.includes('scan-bytes'))
    assert.ok(result.truncatedFiles > 0); assert.ok(result.matches.length > 0)
  } finally { await lease?.close(); await f.close() }
})

test('project_search cannot enter excluded trees through an explicit path or an in-workspace junction alias', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await mkdir(join(f.root, '.git')); await mkdir(join(f.root, 'node_modules'))
    await writeFile(join(f.root, '.git', 'config'), 'hiddenneedle'); await writeFile(join(f.root, 'node_modules', 'dependency.txt'), 'hiddenneedle')
    await symlink(join(f.root, '.git'), join(f.root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    lease = await open(f.workspace)
    for (const path of ['.git', 'node_modules', 'alias']) await assert.rejects(lease.context.call('project_search', { path, query: 'hiddenneedle' }), /excluded/i)
    const result: any = await lease.context.call('project_search', { query: 'hiddenneedle' })
    assert.equal(result.matches.length, 0)
  } finally { await lease?.close(); await f.close() }
})

test('project_search caps small-file scans and can be cancelled while scanning a real project', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await Promise.all(Array.from({ length: 205 }, (_, i) => writeFile(join(f.root, `${i}.txt`), 'reference data')))
    lease = await open(f.workspace)
    const result: any = await lease.context.call('project_search', { query: 'absent literal' })
    assert.equal(result.filesScanned, 200); assert.equal(result.truncated, true); assert.ok(result.limitReasons.includes('scan-files'))
    const controller = new AbortController()
    const running = lease.context.call('project_search', { query: 'reference' }, controller.signal)
    controller.abort(new Error('Reference scan cancelled'))
    await assert.rejects(running, /cancel/i)
  } finally { await lease?.close(); await f.close() }
})

test('closing a lease drains in-flight file work and prevents its result from escaping', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await writeFile(join(f.root, 'README.txt'), 'read cancellation reference'); lease = await open(f.workspace)
    const settled: string[] = []
    const reading = lease.context.call('project_read', { path: 'README.txt' }).then(() => { throw new Error('A closed lease returned file content') }, error => { assert.match(String(error), /abort|cancel|revok|closed/i); settled.push('read') })
    await lease.close(); settled.push('close')
    assert.deepEqual(settled, ['read', 'close']); await reading
  } finally { await lease?.close(); await f.close() }
})

test('project_diff uses the existing bounded Git diff without modifying a temporary repository', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    const git = (args: string[]) => runProcess('git', args, { cwd: f.root, timeoutMs: 5000 })
    assert.equal((await git(['init', '--quiet'])).code, 0)
    await writeFile(join(f.root, 'tracked.txt'), 'before\n'); assert.equal((await git(['add', '--', 'tracked.txt'])).code, 0)
    await writeFile(join(f.root, 'tracked.txt'), 'after\n')
    lease = await open({ ...f.workspace, isGit: true })
    const before = await git(['status', '--porcelain']), result: any = await lease.context.call('project_diff', {})
    assert.match(result.diff, /before/); assert.match(result.diff, /after/); assert.equal(result.truncated, false)
    assert.equal(result.limits.maxChars, 262144); assert.equal((await git(['status', '--porcelain'])).stdout, before.stdout)
  } finally { await lease?.close(); await f.close() }
})

test('project_diff never executes a repository clean filter', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    const git = (args: string[]) => runProcess('git', args, { cwd: f.root, timeoutMs: 5000 })
    assert.equal((await git(['init', '--quiet'])).code, 0)
    const marker = join(f.base, 'filter-ran.txt'), script = join(f.base, 'filter.cjs')
    await writeFile(script, `const fs=require('fs');fs.writeFileSync(process.argv[2],'ran');process.stdin.pipe(process.stdout)`)
    // Stage the baseline before enabling the filter so fixture setup never runs it.
    await writeFile(join(f.root, 'tracked.txt'), 'safe content\n')
    assert.equal((await git(['add', '--', 'tracked.txt'])).code, 0)
    await writeFile(join(f.root, '.gitattributes'), '*.txt filter=reviewmarker\n')
    assert.equal((await git(['config', 'filter.reviewmarker.clean', `node \"${script}\" \"${marker}\"`])).code, 0)
    assert.equal((await git(['config', 'filter.reviewmarker.smudge', 'cat'])).code, 0)
    await writeFile(join(f.root, 'tracked.txt'), 'changed content\n')
    lease = await open({ ...f.workspace, isGit: true }); const result: any = await lease.context.call('project_diff', {})
    assert.match(result.diff, /safe content/); await assert.rejects(readFile(marker), /ENOENT/)
  } finally { await lease?.close(); await f.close() }
})

test('project_diff never executes a repository fsmonitor command', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    const git = (args: string[]) => runProcess('git', args, { cwd: f.root, timeoutMs: 5000 })
    assert.equal((await git(['init', '--quiet'])).code, 0)
    const marker = join(f.base, 'fsmonitor-ran.txt'), script = join(f.base, 'fsmonitor.cjs')
    await writeFile(script, `const fs=require('fs');fs.writeFileSync(process.argv[2],'ran')`)
    await writeFile(join(f.root, 'tracked.txt'), 'safe content\n'); await git(['add', '--', 'tracked.txt'])
    await git(['-c', 'user.name=Omnis Test', '-c', 'user.email=omnis-test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Initial test content'])
    await git(['config', 'core.fsmonitor', `node \"${script}\" \"${marker}\"`])
    await rm(marker, { force: true })
    await writeFile(join(f.root, 'tracked.txt'), 'changed content\n')
    lease = await open({ ...f.workspace, isGit: true }); const result: any = await lease.context.call('project_diff', {})
    assert.match(result.diff, /changed content/); await assert.rejects(readFile(marker), /ENOENT/)
  } finally { await lease?.close(); await f.close() }
})

test('stage and per-call cancellation stop reads, closed leases reject calls, and calls have a stage limit', async () => {
  const f = await fixture(); const controller = new AbortController(); let lease: ProjectLease | undefined
  try {
    await writeFile(join(f.root, 'readme.txt'), 'reference')
    lease = await open(f.workspace, controller.signal)
    const cancelled = new AbortController(); cancelled.abort()
    await assert.rejects(lease.context.call('project_read', { path: 'readme.txt' }, cancelled.signal), /abort|cancel/i)
    controller.abort(); await assert.rejects(lease.context.call('project_list', {}), /abort|cancel|revok|closed/i)
    await lease.close(); await lease.close(); await assert.rejects(lease.context.call('project_diff', {}), /abort|cancel|revok|closed/i)
    await assert.rejects(open(f.workspace, controller.signal), /abort|cancel/i)
    lease = await open(f.workspace)
    for (let i = 0; i < 16; i++) await lease.context.call('project_read', { path: 'readme.txt' })
    await assert.rejects(lease.context.call('project_read', { path: 'readme.txt' }), /call limit/i)
  } finally { await lease?.close(); await f.close() }
})

test('private bridge enforces bearer ownership, exact host/origin, bounded JSON and revocation', async () => {
  const f = await fixture(); let first: ProjectLease | undefined, second: ProjectLease | undefined
  try {
    await writeFile(join(f.root, 'readme.txt'), 'private bridge data')
    first = await open(f.workspace); second = await open(f.workspace)
    const config = first.context.mcp!, env = config.env, origin = env.OMNIS_PROJECT_URL
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/); assert.equal(first.secrets.includes(env.OMNIS_PROJECT_LEASE), true)
    assert.notEqual(first.secrets[0], second.secrets[0])
    const invoke = (headers: Record<string, string> = {}, body: unknown = { method: 'tools/call', params: { name: 'project_read', arguments: { path: 'readme.txt' } } }) => fetch(origin + '/project', { method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${env.OMNIS_PROJECT_LEASE}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    assert.equal((await invoke({ Authorization: `Bearer ${second.secrets[0]}` })).status, 401)
    assert.equal((await invoke({ Origin: 'http://untrusted.example' })).status, 403)
    const wrongHost = await new Promise<number>(resolve => {
      const request = httpRequest(origin + '/project', { method: 'POST', headers: { Host: 'untrusted.example', Origin: origin, Authorization: `Bearer ${env.OMNIS_PROJECT_LEASE}`, 'Content-Type': 'application/json' } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode!)) })
      request.end(JSON.stringify({ method: 'tools/list' }))
    })
    assert.equal(wrongHost, 403)
    assert.equal((await invoke({}, { method: 'tools/call', params: { name: 'capability_invoke', arguments: {} } })).status, 400)
    assert.equal((await invoke({}, { method: 'tools/list', extra: true })).status, 400)
    assert.equal((await invoke({}, { method: 'tools/call', params: { name: 'project_read', arguments: { path: 'x'.repeat(17000) } } })).status, 413)
    const valid = await invoke(); assert.equal(valid.status, 200); assert.equal((await valid.json() as any).content, 'private bridge data')
    await first.close(); await assert.rejects(invoke(), /fetch|connect|socket/i)
  } finally { await first?.close(); await second?.close(); await f.close() }
})

test('project MCP configuration rejects non-loopback URLs and malformed/credential-bearing origins', () => {
  const token = 'a'.repeat(43)
  assert.deepEqual(readProjectBridgeConfig({ OMNIS_PROJECT_URL: 'http://127.0.0.1:12345', OMNIS_PROJECT_LEASE: token }), { origin: 'http://127.0.0.1:12345', token })
  for (const origin of ['https://127.0.0.1:12345', 'http://localhost:12345', 'http://10.0.0.1:12345', 'http://127.0.0.1:12345/', 'http://user:pass@127.0.0.1:12345', 'http://127.0.0.1:12345?query', 'http://127.0.0.1:12345#fragment']) assert.throws(() => readProjectBridgeConfig({ OMNIS_PROJECT_URL: origin, OMNIS_PROJECT_LEASE: token }), /exact loopback/i)
  for (const lease of ['', 'short', 'x'.repeat(43) + '\n']) assert.throws(() => readProjectBridgeConfig({ OMNIS_PROJECT_URL: 'http://127.0.0.1:12345', OMNIS_PROJECT_LEASE: lease }), /ephemeral lease/i)
})

test('project MCP configuration rejects malformed or unbounded task tool allowlists', () => {
  const env = { OMNIS_PROJECT_URL: 'http://127.0.0.1:12345', OMNIS_PROJECT_LEASE: 'a'.repeat(43) }
  for (const allowlist of ['', 'null', '{}', '[1]', '["source_read", "source_read"]', '["capability_invoke"]', JSON.stringify(Array(11).fill('project_read')), ' '.repeat(4097)]) {
    assert.throws(() => readProjectBridgeConfig({ ...env, OMNIS_MCP_TOOL_ALLOWLIST: allowlist }), /allowlist/i)
  }
})

test('project stdio MCP narrows listings and calls to an explicit stage tool allowlist', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await writeFile(join(f.root, 'README.txt'), 'allowlisted read')
    lease = await open(f.workspace)
    const mcp = lease.context.mcp!
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_read', arguments: { path: 'README.txt' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_list', arguments: {} } },
    ].map(value => JSON.stringify(value)).join('\n') + '\n'
    const result = await runProcess(mcp.command, mcp.args, { cwd: f.root, env: { ...process.env, ...mcp.env, OMNIS_MCP_TOOL_ALLOWLIST: '["project_read"]' }, input, timeoutMs: 10000, maxOutputBytes: 2097152 })
    assert.equal(result.code, 0, result.stderr)
    const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(replies[0].result.tools.map((tool: any) => tool.name), ['project_read'])
    assert.equal(JSON.parse(replies[1].result.content[0].text).content, 'allowlisted read')
    assert.equal(replies[2].error.code, -32602)
  } finally { await lease?.close(); await f.close() }
})

test('project MCP bounds malformed lines, recovers for following requests and refuses a revoked bridge', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    lease = await open(f.workspace); const mcp = lease.context.mcp!
    const list = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const result = await runProcess(mcp.command, mcp.args, { cwd: f.root, env: { ...process.env, ...mcp.env }, input: 'x'.repeat(16385) + '\n{bad JSON}\n' + list + '\n', timeoutMs: 10000, maxOutputBytes: 2097152 })
    assert.equal(result.code, 0)
    const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(replies.length, 3); assert.equal(replies[0].error.code, -32600); assert.equal(replies[1].error.code, -32700)
    assert.equal(replies[2].result.tools.length, 4)
    await lease.close()
    const revoked = await runProcess(mcp.command, mcp.args, { cwd: f.root, env: { ...process.env, ...mcp.env }, input: list + '\n', timeoutMs: 10000, maxOutputBytes: 2097152 })
    assert.equal(JSON.parse(revoked.stdout.trim()).error.code, -32603); assert.equal(revoked.stdout.includes(lease.secrets[0]), false)
  } finally { await lease?.close(); await f.close() }
})

test('project stdio MCP lists only project tools and forwards a real read through its private bridge', async () => {
  const f = await fixture(); let lease: ProjectLease | undefined
  try {
    await writeFile(join(f.root, 'README.txt'), 'stdio reference')
    lease = await open(f.workspace)
    const mcp = lease.context.mcp!
    const input = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'local-fixture', version: '1' } } }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_read', arguments: { path: 'README.txt' } } }, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'capability_invoke', arguments: {} } }].map(value => JSON.stringify(value)).join('\n') + '\n'
    const result = await runProcess(mcp.command, mcp.args, { cwd: f.root, env: { ...process.env, ...mcp.env }, input, timeoutMs: 10000, maxOutputBytes: 2097152 })
    assert.equal(result.code, 0, result.stderr)
    const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(replies[0].result.serverInfo.name, 'omnis-project-read')
    assert.deepEqual(replies[1].result.tools.map((tool: any) => tool.name), ['project_list', 'project_read', 'project_search', 'project_diff'])
    assert.equal(JSON.parse(replies[2].result.content[0].text).content, 'stdio reference')
    assert.equal(replies[3].error.code, -32602); assert.equal(result.stdout.includes(lease.secrets[0]), false)
  } finally { await lease?.close(); await f.close() }
})
