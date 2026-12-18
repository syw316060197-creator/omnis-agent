import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { discoverNativeCommand } from '../src/server/native-discovery.js'
import { createEngines } from '../src/server/engines.js'

test('native npm shims resolve known package JavaScript directly without executing wrappers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-native-discovery-'))
  try {
    const cases = [
      { id: 'codex', bin: 'codex', packageName: '@openai/codex', entry: 'bin/codex.js', key: 'OMNIS_CODEX_PATH' },
      { id: 'claude', bin: 'claude', packageName: '@anthropic-ai/claude-code', entry: 'cli.js', key: 'OMNIS_CLAUDE_PATH' },
      { id: 'gemini', bin: 'gemini', packageName: '@google/gemini-cli', entry: 'bundle/gemini.js', key: 'OMNIS_GEMINI_PATH' },
      { id: 'deepseek', bin: 'dsh', packageName: '@deepseek-ai/dsh', entry: 'lib/bin.js', key: 'OMNIS_DEEPSEEK_PATH' },
    ] as const
    for (const row of cases) {
      const wrapper = join(root, row.bin + '.cmd'), entry = join(root, 'node_modules', row.packageName, row.entry)
      await mkdir(dirname(entry), { recursive: true })
      await writeFile(entry, '')
      await writeFile(wrapper, '@echo wrapper must not run\r\nexit /b 92')
      assert.deepEqual(await discoverNativeCommand(row.id, { env: { [row.key]: wrapper }, platform: 'win32' }), { command: process.execPath, prefix: [entry] })
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('native npm bin declarations resolve package-contained Win32 executable bins directly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-native-executable-bin-'))
  try {
    const packageRoot = join(root, 'node_modules', '@anthropic-ai', 'claude-code')
    const executable = join(packageRoot, 'bin', 'claude.exe')
    const wrapper = join(root, 'claude.cmd')
    await mkdir(dirname(executable), { recursive: true })
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ bin: { claude: 'bin/claude.exe' } }))
    await writeFile(executable, 'synthetic native executable')
    await writeFile(wrapper, '@echo wrapper text must not execute')

    assert.deepEqual(await discoverNativeCommand('claude', { env: { OMNIS_CLAUDE_PATH: wrapper }, platform: 'win32' }), { command: executable, prefix: [] })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('DeepSeek desktop install is a PATH fallback with Electron mode scoped to its child command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-deepseek-desktop-discovery-'))
  try {
    const install = join(root, 'Programs', 'DeepSeek Harness')
    const executable = join(install, 'DeepSeek Harness.exe')
    const archive = join(install, 'resources', 'app.asar')
    const cli = join(archive, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    await mkdir(dirname(archive), { recursive: true })
    await writeFile(executable, 'synthetic executable')
    await writeFile(archive, 'synthetic asar')

    assert.deepEqual(await discoverNativeCommand('deepseek', { env: { LOCALAPPDATA: root, PATH: '' }, platform: 'win32' }), {
      command: executable, prefix: ['--expose-internals', cli], env: { ELECTRON_RUN_AS_NODE: '1' },
    })
    assert.equal(await discoverNativeCommand('deepseek', { env: { LOCALAPPDATA: root, OMNIS_DEEPSEEK_PATH: join(root, 'missing.exe'), PATH: '' }, platform: 'win32' }), null)
    const explicit = join(root, 'explicit.exe')
    await writeFile(explicit, 'synthetic explicit executable')
    assert.deepEqual(await discoverNativeCommand('deepseek', { env: { LOCALAPPDATA: root, OMNIS_DEEPSEEK_PATH: explicit, PATH: '' }, platform: 'win32' }), { command: explicit, prefix: [] })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('native discovery respects explicit missing paths and ignores unsafe PATH directories and unknown command wrappers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-native-untrusted-path-'))
  try {
    await writeFile(join(root, 'claude.exe'), '')
    await writeFile(join(root, 'gemini.ps1'), 'throw "never execute a wrapper"')
    assert.equal(await discoverNativeCommand('claude', { env: { OMNIS_CLAUDE_PATH: join(root, 'absent.exe'), PATH: root }, platform: 'win32' }), null)
    assert.equal(await discoverNativeCommand('claude', { env: { PATH: '.;relative;' }, platform: 'win32' }), null)
    assert.equal(await discoverNativeCommand('gemini', { env: { PATH: root }, platform: 'win32' }), null)
    assert.deepEqual(await discoverNativeCommand('claude', { env: { PATH: root }, platform: 'win32' }), { command: join(root, 'claude.exe'), prefix: [] })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('native discovery safely rejects an unknown engine id', async () => {
  assert.equal(await discoverNativeCommand('unknown' as never), null)
})

test('native discovery never follows an npm bin declaration outside the known package root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-native-package-escape-'))
  try {
    const packageRoot = join(root, 'node_modules', '@anthropic-ai', 'claude-code')
    await mkdir(packageRoot, { recursive: true })
    await writeFile(join(root, 'claude.cmd'), '@echo no')
    await writeFile(join(root, 'outside.js'), '')
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ bin: { claude: '../../../outside.js' } }))
    assert.equal(await discoverNativeCommand('claude', { env: { OMNIS_CLAUDE_PATH: join(root, 'claude.cmd') }, platform: 'win32' }), null)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('engine creation registers each discovered native adapter with its advertised capabilities', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-native-registry-'))
  const paths = {
    OMNIS_CODEX_PATH: join(root, 'codex.mjs'),
    OMNIS_CLAUDE_PATH: join(root, 'claude.mjs'),
    OMNIS_GEMINI_PATH: join(root, 'gemini.mjs'),
    OMNIS_DEEPSEEK_PATH: join(root, 'deepseek.mjs'),
  }
  const previous = Object.fromEntries(Object.keys(paths).map(key => [key, process.env[key]]))
  try {
    for (const path of Object.values(paths)) await writeFile(path, '')
    Object.assign(process.env, paths)
    const engines = await createEngines()
    for (const id of ['codex', 'claude', 'gemini', 'deepseek']) assert.equal(engines.get(id)?.descriptor.ready, true, id)
    assert.equal(engines.get('codex')?.descriptor.capabilities.nativeSession, true)
    assert.equal(engines.get('codex')?.descriptor.capabilities.nativeChat, true)
    assert.equal(engines.get('codex')?.descriptor.capabilities.textDelegation, true)
    assert.equal(engines.get('claude')?.descriptor.capabilities.textDelegation, true)
    assert.equal(engines.get('gemini')?.descriptor.capabilities.textDelegation, false)
    assert.equal(engines.get('deepseek')?.descriptor.capabilities.nativeSession, true)
    assert.equal(engines.get('openai')?.descriptor.capabilities.textDelegation, true)
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    await rm(root, { recursive: true, force: true })
  }
})
