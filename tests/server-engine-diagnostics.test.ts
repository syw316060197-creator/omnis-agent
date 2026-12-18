import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const diagnosticsModule = await import('../src/server/engine-diagnostics.js').catch(() => null)
type Check = (engineId: string, options?: Record<string, unknown>) => Promise<any>
type RunCheck = (engineId: string, command: { command: string; prefix: string[]; env?: NodeJS.ProcessEnv } | null, options?: Record<string, unknown>) => Promise<any>

function getCheck(): Check {
  assert.ok(diagnosticsModule, 'engine diagnostics module is available')
  assert.equal(typeof diagnosticsModule.checkNativeEngineVersion, 'function', 'version check is exported')
  return diagnosticsModule.checkNativeEngineVersion as Check
}

function getRunCheck(): RunCheck {
  assert.ok(diagnosticsModule, 'engine diagnostics module is available')
  assert.equal(typeof diagnosticsModule.runNativeVersionCheck, 'function', 'command based version runner is exported')
  return diagnosticsModule.runNativeVersionCheck as RunCheck
}

async function withEnvironment<T>(values: Record<string, string>, action: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  try {
    Object.assign(process.env, values)
    return await action()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('unknown engines remain unknown and are never probed', async () => {
  const check = getCheck()
  const result = await check('plugin-engine', {
    declaredCapabilities: { steer: false, tools: false, write: false },
  })

  assert.equal(result.engineId, 'plugin-engine')
  assert.equal(result.status, 'unknown-engine')
  assert.equal(result.discovery, 'unknown')
  assert.equal(result.version, null)
  assert.equal(result.checkedAt, null)
  assert.equal(result.authentication, 'unverified')
  assert.equal(result.declaredCapabilities, null)
})

test('version check runs only --version and omits Omnis credentials from the child environment', async () => {
  const check = getCheck()
  const root = await mkdtemp(join(tmpdir(), 'omnis-engine-version-'))
  const executable = join(root, 'codex.mjs')
  await writeFile(executable, [
    "const leaked = Object.keys(process.env).some(key => /^omnis_/i.test(key) || /^node_options$/i.test(key))",
    "const safe = process.argv.slice(2).join(' ') === '--version' && !leaked",
    "process.stdout.write(safe ? 'Codex CLI 1.2.3-rc.5\\n' : 'unsafe invocation')",
  ].join('\n'))
  const capabilities = { steer: false, tools: true, write: false, fileWrite: false, shellExec: false }

  try {
    const result = await withEnvironment({
      OMNIS_CODEX_PATH: executable,
      omnis_access_token: 'test-access-token',
      OmNiS_API_KEY: 'test-api-key',
      node_options: '--no-warnings',
    }, () => check('codex', { declaredCapabilities: capabilities }))

    assert.equal(result.status, 'checked')
    assert.equal(result.discovery, 'found')
    assert.equal(result.version, '1.2.3-rc.5')
    assert.equal(result.authentication, 'unverified')
    assert.deepEqual(result.declaredCapabilities, capabilities)
    assert.ok(Number.isFinite(Date.parse(result.checkedAt)))
    assert.deepEqual(JSON.parse(JSON.stringify(result)).declaredCapabilities, capabilities)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('command based version runner uses an isolated minimal environment', async () => {
  const runCheck = getRunCheck()
  const root = await mkdtemp(join(tmpdir(), 'omnis-engine-version-env-'))
  const executable = join(root, 'probe.mjs')
  await writeFile(executable, [
    "const forbidden = Object.keys(process.env).some(key => /^(omnis_|node_options$|test_engine_|npm_config_)/i.test(key))",
    "const isolatedHome = process.env.HOME && process.env.HOME !== process.env.TEST_ENGINE_HOME && process.env.HOME.startsWith(process.env.TEMP || process.env.TMP)",
    "process.stdout.write(!forbidden && isolatedHome && process.env.PATH ? '2.4.1' : 'unsafe 2.4.1')",
  ].join('\n'))

  try {
    const result = await withEnvironment({
      TEST_ENGINE_HOME: root,
      OMNIS_API_KEY: 'secret',
      NODE_OPTIONS: '--no-warnings',
      TEST_ENGINE_SECRET: 'secret',
      NPM_CONFIG_USERCONFIG: join(root, 'npmrc'),
    }, () => runCheck('codex', {
      command: process.execPath,
      prefix: [executable],
      env: { OMNIS_ACCESS_TOKEN: 'command-secret', ELECTRON_RUN_AS_NODE: '1' },
    }))

    assert.equal(result.status, 'checked')
    assert.equal(result.version, '2.4.1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('version output without a plausible semantic version is not accepted as a check', async () => {
  const check = getCheck()
  const root = await mkdtemp(join(tmpdir(), 'omnis-engine-version-invalid-'))
  const executable = join(root, 'claude.mjs')
  await writeFile(executable, "process.stdout.write('Claude CLI: authentication token=should-not-be-saved')")

  try {
    const result = await withEnvironment({ OMNIS_CLAUDE_PATH: executable }, () => check('claude'))

    assert.equal(result.status, 'failed')
    assert.equal(result.failure, 'invalid-version')
    assert.equal(result.version, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unrecognized command wrappers are not executed during a version check', async () => {
  const check = getCheck()
  const root = await mkdtemp(join(tmpdir(), 'omnis-engine-version-wrapper-'))
  const marker = join(root, 'wrapper-ran.txt')
  const wrapper = join(root, 'claude.cmd')
  await writeFile(wrapper, '@echo wrapper > "' + marker + '"')

  try {
    const result = await withEnvironment({ OMNIS_CLAUDE_PATH: wrapper }, () => check('claude'))

    assert.equal(result.status, 'not-found')
    assert.equal(result.discovery, 'not-found')
    assert.equal(result.version, null)
    await assert.rejects(readFile(marker))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('version output is rejected when it exceeds the configured bound', async () => {
  const check = getCheck()
  const root = await mkdtemp(join(tmpdir(), 'omnis-engine-version-output-'))
  const executable = join(root, 'gemini.mjs')
  await writeFile(executable, "process.stdout.write('v'.repeat(4096))")

  try {
    const result = await withEnvironment({ OMNIS_GEMINI_PATH: executable }, () => check('gemini', { maxOutputBytes: 128 }))

    assert.equal(result.status, 'failed')
    assert.equal(result.failure, 'output-limit')
    assert.equal(result.version, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('version check has a bounded timeout', async () => {
  const check = getCheck()
  const root = await mkdtemp(join(tmpdir(), 'omnis-engine-version-timeout-'))
  const executable = join(root, 'deepseek.mjs')
  await writeFile(executable, "setInterval(() => {}, 1000)")

  try {
    const result = await withEnvironment({ OMNIS_DEEPSEEK_PATH: executable }, () => check('deepseek', { timeoutMs: 50 }))

    assert.equal(result.status, 'failed')
    assert.equal(result.failure, 'timeout')
    assert.equal(result.version, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
