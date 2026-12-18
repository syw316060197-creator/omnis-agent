import test from 'node:test'
import assert from 'node:assert/strict'
import { delegatedAnalysis } from '../src/server/delegated-analysis.js'
import type { ExecutionResult } from '../src/server/engines.js'

const usage = (inputTokens: number | null, outputTokens: number | null): ExecutionResult['usage'] => ({ inputTokens, outputTokens, cachedTokens: 0, costUsd: null })
const result = (content: string, inputTokens = 10, outputTokens = 5): ExecutionResult => ({ content, usage: usage(inputTokens, outputTokens) })
const noSignal = () => new AbortController().signal

test('plain first response is returned without attempting nested analysis', async () => {
  const prompts: string[] = []
  const records: unknown[] = []
  const answer = await delegatedAnalysis(async prompt => { prompts.push(prompt); return result('direct answer') }, 'Review the workspace', noSignal(), value => records.push(value))
  assert.equal(answer.content, 'direct answer')
  assert.equal(prompts.length, 1)
  assert.deepEqual(records, [])
})

test('one valid opt-in question runs a bounded read-only analyst and combines evidence', async () => {
  const prompts: string[] = []
  const records: { question: string; result?: string; status: string; error?: string }[] = []
  const answer = await delegatedAnalysis(async prompt => {
    prompts.push(prompt)
    return prompts.length === 1 ? result('{"question":"Check the migration risks"}', 7, 3) : result('The migration needs a rollback checkpoint.', 11, 4)
  }, 'Original request', noSignal(), value => records.push(value))

  assert.equal(prompts.length, 2)
  assert.match(prompts[1]!, /Check the migration risks/)
  assert.match(prompts[1]!, /Original request/)
  assert.match(prompts[1]!, /Do not delegate|no further delegation/i)
  assert.match(answer.content, /Nested analyst question: Check the migration risks/)
  assert.match(answer.content, /rollback checkpoint/)
  assert.deepEqual(records.map(item => item.status), ['running', 'completed'])
  assert.deepEqual(answer.usage, { inputTokens: 18, outputTokens: 7, cachedTokens: 0, costUsd: null })
})

test('malformed initial delegation attempts are rejected before another nested call', async () => {
  for (const malformed of ['{"question":}', '{"question":"x","extra":true}', '{"question":""}', JSON.stringify({ question: 'q'.repeat(4001) })]) {
    let calls = 0
    await assert.rejects(() => delegatedAnalysis(async () => { calls++; return result(malformed) }, 'Request', noSignal(), () => {}), /delegat|question/i)
    assert.equal(calls, 1)
  }

})

test('nested evidence stays bounded and failed attempts are recorded with unknown aggregate usage', async () => {
  const records: { question: string; result?: string; status: string; error?: string }[] = []
  const failed = await delegatedAnalysis(async prompt => {
    if (prompt.includes('OMNIS_NESTED_ANALYST')) throw new Error('analyst unavailable')
    return result('{"question":"Investigate this"}', 3, 2)
  }, 'Request', noSignal(), value => records.push(value))
  assert.deepEqual(records.map(item => item.status), ['running', 'failed'])
  assert.match(records[1]!.error!, /unavailable/)
  assert.match(failed.content, /Nested analyst failed: analyst unavailable/)
  assert.deepEqual(failed.usage, { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null })

  await assert.rejects(() => delegatedAnalysis(async () => result('x'.repeat(32769)), 'Request', noSignal(), () => {}), /32768|limit/i)
})

test('nested response cannot request another analyst and is recorded as a failed attempt', async () => {
  let calls = 0
  const records: { question: string; result?: string; status: string; error?: string }[] = []
  const answer = await delegatedAnalysis(async () => {
    calls++
    return calls === 1 ? result('{"question":"Read the schema"}') : result('{"question":"Read another file"}')
  }, 'Request', noSignal(), value => records.push(value))
  assert.equal(calls, 2)
  assert.deepEqual(records.map(item => item.status), ['running', 'failed'])
  assert.match(answer.content, /Nested delegation is not allowed/)
  assert.deepEqual(answer.usage, { inputTokens: 20, outputTokens: 10, cachedTokens: 0, costUsd: null })
})

test('an aborted signal stops before invoking the optional analyst', async () => {
  const controller = new AbortController()
  let calls = 0
  const pending = delegatedAnalysis(async () => {
    calls++
    if (calls === 1) { controller.abort(new Error('cancelled')); return result('{"question":"Inspect the lock"}') }
    return result('must not run')
  }, 'Request', controller.signal, () => {})
  await assert.rejects(pending, /cancelled/)
  assert.equal(calls, 1)
})
